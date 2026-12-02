//! Rust client for Doppler feeds: `load` a manifest, `deploy` once, then `update` and `read`.

use std::{
    fmt,
    marker::PhantomData,
    time::{SystemTime, UNIX_EPOCH},
};

pub use doppler;
use doppler::{
    feed_address, generate, payload_size, program_address, read, update_cu, update_data, Manifest,
    Pod, FEED_SEED, HEADER, PROGRAMDATA_HEADER,
};
use solana_client::{client_error::ClientError, rpc_client::RpcClient};
use solana_instruction::{AccountMeta, Instruction};
use solana_loader_v3_interface::{instruction as loader, state::UpgradeableLoaderState};
use solana_message::{v1, CompileError, Hash, VersionedMessage};
use solana_pubkey::Pubkey;
pub use solana_rent::Rent;
use solana_sdk_ids::bpf_loader_upgradeable;
use solana_signature::Signature;
use solana_signer::{signers::Signers, SignerError};
use solana_system_interface::instruction::create_account_with_seed;
use solana_transaction::versioned::VersionedTransaction;

/// `DEFAULT_COMPUTE_UNITS` of the system program, for the top-level `create_account`s and the
/// loader's `create_account` CPI.
const BUILTIN_IX_CU: u32 = 150;
/// A deploy's own units: three `create_account`s, the loader's `create_account` CPI, and four
/// loader-v3 instructions at 2_370 each. Measured at 10_080 on surfpool 1.8.0 for 328, 392 and
/// 336-byte programs; pinned by the live tests.
const DEPLOY_CU: u32 = 4 * BUILTIN_IX_CU + 4 * 2_370;
/// SIMD-0186.
const ACCOUNT_OVERHEAD: u32 = 64;
/// Builtin and sysvar data a deploy loads: the system program, 21 bytes on mainnet and 14 on devnet,
/// where a limit only needs to cover the larger; the loader; the rent and clock sysvars.
const DEPLOY_LOADED_DATA: u32 = 21 + 37 + 17 + 40;
/// Loader-v3 program account: tag, programdata address.
const PROGRAM_ACCOUNT_LEN: u32 = 4 + 32;
/// The buffer lives only inside the deploy transaction, so one seed serves every deploy.
const BUFFER_SEED: &str = "buf";
/// `FeeStructure::default()`.
const LAMPORTS_PER_SIGNATURE: u64 = 5_000;

#[derive(Debug)]
pub enum Error {
    Doppler(doppler::Error),
    Rpc(ClientError),
    Compile(CompileError),
    Message(v1::MessageError),
    Payload { manifest: usize, value: usize },
    Missing(Pubkey),
    Sign(SignerError),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Doppler(e) => e.fmt(f),
            Error::Rpc(e) => e.fmt(f),
            Error::Compile(e) => e.fmt(f),
            Error::Message(e) => e.fmt(f),
            Error::Payload { manifest, value } => {
                write!(
                    f,
                    "the manifest payload is {manifest} bytes, the value type is {value}"
                )
            }
            Error::Missing(key) => write!(f, "{key} must sign"),
            Error::Sign(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Doppler(e) => Some(e),
            Error::Rpc(e) => Some(e),
            Error::Compile(e) => Some(e),
            Error::Message(e) => Some(e),
            Error::Sign(e) => Some(e),
            Error::Payload { .. } | Error::Missing(_) => None,
        }
    }
}

impl From<doppler::Error> for Error {
    fn from(e: doppler::Error) -> Self {
        Error::Doppler(e)
    }
}

impl From<ClientError> for Error {
    fn from(e: ClientError) -> Self {
        Error::Rpc(e)
    }
}

impl From<CompileError> for Error {
    fn from(e: CompileError) -> Self {
        Error::Compile(e)
    }
}

impl From<v1::MessageError> for Error {
    fn from(e: v1::MessageError) -> Self {
        Error::Message(e)
    }
}

impl From<SignerError> for Error {
    fn from(e: SignerError) -> Self {
        Error::Sign(e)
    }
}

/// Sign with every signer the message requires, ignore the ones it does not, and name the
/// first one it still lacks.
fn sign<S: Signers + ?Sized>(
    mut tx: VersionedTransaction,
    signers: &S,
) -> Result<VersionedTransaction, Error> {
    let message = tx.message.serialize();
    let keys = signers.pubkeys();
    let signatures = signers.try_sign_message(&message)?;
    let required = tx.message.header().num_required_signatures as usize;
    let account_keys = tx.message.static_account_keys();
    for (key, signature) in keys.iter().zip(signatures) {
        if let Some(position) = account_keys[..required].iter().position(|k| k == key) {
            tx.signatures[position] = signature;
        }
    }
    match tx
        .signatures
        .iter()
        .position(|s| *s == Signature::default())
    {
        Some(missing) => Err(Error::Missing(account_keys[missing])),
        None => Ok(tx),
    }
}

/// `unit_price` is the priority fee in micro-lamports per compute unit; `send` converts it to the
/// total priority fee the v1 message carries.
#[derive(Clone, Copy)]
pub struct SendOptions<'a> {
    pub rpc: &'a RpcClient,
    pub unit_price: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reading<T> {
    pub sequence: u64,
    pub value: T,
}

/// The resources and fee for one Doppler transaction. `compute_units` and `loaded_bytes` are exactly
/// what the v1 message config sets for a transaction holding only the Doppler instructions and using
/// the admin as fee payer; `loaded_bytes` includes the auto-loaded programdata account on an update,
/// and on a deploy includes the payer while conservatively counting created accounts.
/// `priority_fee` is `ceil(unit_price * compute_units / 1e6)` lamports, and `lamports` is the total
/// fee: 5,000 per signature plus `priority_fee`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub compute_units: u32,
    pub loaded_bytes: u32,
    pub priority_fee: u64,
    pub lamports: u64,
}

impl Budget {
    /// The message-level config a v1 transaction carries for this budget.
    pub const fn config(&self) -> v1::TransactionConfig {
        v1::TransactionConfig::empty()
            .with_compute_unit_limit(self.compute_units)
            .with_loaded_accounts_data_size_limit(self.loaded_bytes)
            .with_priority_fee(self.priority_fee)
    }
}

/// The raw update instruction, which the admin signs, and its budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateInstruction {
    pub instruction: Instruction,
    pub budget: Budget,
}

/// The raw deploy instructions and their budget: create and fill the buffer, create the program,
/// deploy it immutable, create the feed. The admin pays and is the only signer.
pub struct DeployInstructions {
    pub instructions: Vec<Instruction>,
    pub budget: Budget,
}

/// `ceil(unit_price * compute_units / 1_000_000)`, saturated like Agave's prioritization fee.
const fn priority_fee(unit_price: u64, compute_units: u32) -> u64 {
    let fee = (unit_price as u128 * compute_units as u128).div_ceil(1_000_000);
    if fee > u64::MAX as u128 {
        u64::MAX
    } else {
        fee as u64
    }
}

/// One program, one admin, one payload type, one feed account, one way to send.
pub struct DopplerClient<'a, T> {
    pub manifest: Manifest,
    pub options: SendOptions<'a>,
    program: Pubkey,
    admin: Pubkey,
    value: PhantomData<T>,
}

impl<'a, T: Pod> DopplerClient<'a, T> {
    /// Checks `T` against the manifest's fields and derives the program and the feed account.
    pub fn load(manifest: Manifest, options: SendOptions<'a>) -> Result<Self, Error> {
        let size = payload_size(&manifest.fields)?;
        if size != size_of::<T>() {
            return Err(Error::Payload {
                manifest: size,
                value: size_of::<T>(),
            });
        }
        Ok(Self {
            program: Pubkey::from(program_address(&manifest.admin, &manifest.seed)?),
            admin: Pubkey::from(manifest.admin),
            options,
            value: PhantomData,
            manifest,
        })
    }

    /// The feed account.
    pub fn address(&self) -> Pubkey {
        Pubkey::from(feed_address(self.admin.as_array(), self.program.as_array()))
    }

    /// `create_with_seed(admin, seed, loader)`.
    pub fn program(&self) -> Pubkey {
        self.program
    }

    pub fn deploy(&self) -> Deploy<'_, T> {
        Deploy {
            doppler: self,
            rent: None,
        }
    }

    /// `sequence` is any strictly increasing u64; unix milliseconds, `now_ms()`, is the convention.
    pub fn update(&self, sequence: u64, value: &T) -> Update<'_, T> {
        Update {
            doppler: self,
            sequence,
            value: *value,
        }
    }

    pub fn read(&self) -> Result<Reading<T>, Error> {
        let account = self.options.rpc.get_account(&self.address())?;
        let feed = read(
            &account.data,
            account.owner.as_array(),
            self.program.as_array(),
            size_of::<T>(),
        )?;
        Ok(Reading {
            sequence: feed.sequence,
            value: feed.value(),
        })
    }

    fn elf(&self) -> Vec<u8> {
        generate(self.admin.as_array(), size_of::<T>())
    }

    fn budget(&self, compute_units: u32, loaded_bytes: u32) -> Budget {
        let priority_fee = priority_fee(self.options.unit_price, compute_units);
        Budget {
            compute_units,
            loaded_bytes,
            priority_fee,
            lamports: LAMPORTS_PER_SIGNATURE + priority_fee,
        }
    }

    /// One unsigned transaction v1 with the budget in its message and no compute-budget
    /// instructions.
    fn transaction(
        &self,
        instructions: &[Instruction],
        budget: &Budget,
        blockhash: Hash,
    ) -> Result<VersionedTransaction, Error> {
        let message = v1::Message::try_compile_with_config(
            &self.admin,
            instructions,
            blockhash,
            budget.config(),
        )?;
        message.validate()?;
        Ok(VersionedTransaction {
            signatures: vec![Signature::default(); message.header.num_required_signatures as usize],
            message: VersionedMessage::V1(message),
        })
    }

    fn send<S: Signers + ?Sized>(
        &self,
        instructions: &[Instruction],
        budget: &Budget,
        signers: &S,
    ) -> Result<Signature, Error> {
        let blockhash = self.options.rpc.get_latest_blockhash()?;
        let tx = sign(self.transaction(instructions, budget, blockhash)?, signers)?;
        Ok(self.options.rpc.send_and_confirm_transaction(&tx)?)
    }
}

pub struct Update<'a, T> {
    doppler: &'a DopplerClient<'a, T>,
    sequence: u64,
    value: T,
}

impl<T: Pod> Update<'_, T> {
    /// The raw instruction and its budget, for your own transaction.
    pub fn instruction(&self) -> UpdateInstruction {
        let d = self.doppler;
        let loaded_bytes = 4 * ACCOUNT_OVERHEAD
            + PROGRAM_ACCOUNT_LEN
            + (PROGRAMDATA_HEADER + d.elf().len()) as u32
            + (HEADER + size_of::<T>()) as u32;
        UpdateInstruction {
            instruction: Instruction {
                program_id: d.program,
                accounts: vec![
                    AccountMeta::new_readonly(d.admin, true),
                    AccountMeta::new(d.address(), false),
                ],
                data: update_data(self.sequence, doppler::bytemuck::bytes_of(&self.value)),
            },
            budget: d.budget(update_cu(size_of::<T>()), loaded_bytes),
        }
    }

    /// Exact budget, signed by the admin, who pays, confirmed.
    pub fn send<S: Signers + ?Sized>(&self, signers: &S) -> Result<Signature, Error> {
        let UpdateInstruction {
            instruction,
            budget,
        } = self.instruction();
        self.doppler.send(&[instruction], &budget, signers)
    }
}

pub struct Deploy<'a, T> {
    doppler: &'a DopplerClient<'a, T>,
    rent: Option<Rent>,
}

struct DeployLayout {
    elf: Vec<u8>,
    buffer_len: usize,
    program_len: usize,
    feed_len: usize,
}

struct RentAmounts {
    buffer: u64,
    program: u64,
    feed: u64,
}

impl<T: Pod> Deploy<'_, T> {
    /// Use a rent snapshot rather than querying the cluster for the buffer, program and feed.
    #[must_use]
    pub fn with_rent(mut self, rent: Rent) -> Self {
        self.rent = Some(rent);
        self
    }

    /// The raw instructions and their budget, for your own transaction. The program and the buffer
    /// are seeded accounts of the admin, so nothing but the admin signs.
    ///
    /// Uses the configured rent snapshot, or queries the cluster's current rent-exempt minimum.
    ///
    /// # Errors
    ///
    /// Returns an RPC error if the rent-exempt balances cannot be fetched.
    pub fn instructions(&self) -> Result<DeployInstructions, Error> {
        let d = self.doppler;
        let elf = d.elf();
        let layout = DeployLayout {
            buffer_len: UpgradeableLoaderState::size_of_buffer(elf.len()),
            program_len: UpgradeableLoaderState::size_of_program(),
            feed_len: HEADER + size_of::<T>(),
            elf,
        };
        let rent = match &self.rent {
            Some(rent) => RentAmounts {
                buffer: rent.minimum_balance(layout.buffer_len),
                program: rent.minimum_balance(layout.program_len),
                feed: rent.minimum_balance(layout.feed_len),
            },
            None => {
                let rpc = d.options.rpc;
                RentAmounts {
                    buffer: rpc.get_minimum_balance_for_rent_exemption(layout.buffer_len)?,
                    program: rpc.get_minimum_balance_for_rent_exemption(layout.program_len)?,
                    feed: rpc.get_minimum_balance_for_rent_exemption(layout.feed_len)?,
                }
            }
        };
        Ok(self.build(layout, rent))
    }

    fn build(&self, layout: DeployLayout, rent: RentAmounts) -> DeployInstructions {
        let d = self.doppler;
        let DeployLayout {
            elf,
            buffer_len,
            program_len,
            feed_len,
        } = layout;
        let elf_len = elf.len();
        let loader = bpf_loader_upgradeable::id();
        let buffer =
            Pubkey::create_with_seed(&d.admin, BUFFER_SEED, &loader).expect("a short seed");
        let mut instructions = vec![create_account_with_seed(
            &d.admin,
            &buffer,
            &d.admin,
            BUFFER_SEED,
            rent.buffer,
            buffer_len as u64,
            &loader,
        )];
        instructions.extend(
            loader::create_buffer(&d.admin, &buffer, &d.admin, 0, elf_len)
                .expect("loader instruction")
                .pop(),
        );
        instructions.push(loader::write(&buffer, &d.admin, 0, elf));
        instructions.push(create_account_with_seed(
            &d.admin,
            &d.program,
            &d.admin,
            &d.manifest.seed,
            rent.program,
            program_len as u64,
            &loader,
        ));
        instructions.extend(
            loader::deploy_with_max_program_len(
                &d.admin, &d.program, &buffer, &d.admin, 0, elf_len,
            )
            .expect("loader instruction")
            .pop(),
        );
        instructions.push(loader::set_upgrade_authority(&d.program, &d.admin, None));
        instructions.push(create_account_with_seed(
            &d.admin,
            &d.address(),
            &d.admin,
            FEED_SEED,
            rent.feed,
            feed_len as u64,
            &d.program,
        ));
        DeployInstructions {
            instructions,
            budget: d.budget(DEPLOY_CU, 9 * ACCOUNT_OVERHEAD + DEPLOY_LOADED_DATA),
        }
    }

    /// Exact budget, one transaction: writes the program, deploys it immutable, and creates the
    /// feed account. The admin signs and pays.
    pub fn send<S: Signers + ?Sized>(&self, signers: &S) -> Result<Signature, Error> {
        let DeployInstructions {
            instructions,
            budget,
        } = self.instructions()?;
        self.doppler.send(&instructions, &budget, signers)
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock before 1970")
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use doppler::{price_no_older_than, Field, Price, Ty};
    use solana_client::rpc_request::RpcRequest;
    use solana_keypair::Keypair;
    use solana_signer::Signer;
    use std::collections::HashMap;

    fn manifest(fields: Vec<Field>) -> Manifest {
        Manifest {
            admin: Pubkey::new_unique().to_bytes(),
            seed: "SOL/USD".into(),
            fields,
        }
    }

    fn options(rpc: &RpcClient) -> SendOptions<'_> {
        SendOptions {
            rpc,
            unit_price: 1_000,
        }
    }

    fn rpc() -> RpcClient {
        RpcClient::new("http://localhost:8899")
    }

    /// Exercise the real deploy path: the mock returns the same synthetic rent for every size.
    fn rpc_with_rent() -> RpcClient {
        let mocks = HashMap::from([(
            RpcRequest::GetMinimumBalanceForRentExemption,
            serde_json::json!(1_000_000u64),
        )]);
        RpcClient::new_mock_with_mocks("succeeds", mocks)
    }

    fn u64_fields() -> Vec<Field> {
        vec![Field {
            name: "price".into(),
            ty: Ty::U64,
            len: 1,
        }]
    }

    fn price_fields() -> Vec<Field> {
        vec![
            Field {
                name: "price".into(),
                ty: Ty::I64,
                len: 1,
            },
            Field {
                name: "conf".into(),
                ty: Ty::U64,
                len: 1,
            },
            Field {
                name: "expo".into(),
                ty: Ty::I32,
                len: 1,
            },
        ]
    }

    #[test]
    fn load_checks_the_payload_type_against_the_schema() {
        let rpc = rpc();
        assert!(matches!(
            DopplerClient::<u32>::load(manifest(u64_fields()), options(&rpc)),
            Err(Error::Payload {
                manifest: 8,
                value: 4
            })
        ));
        assert!(DopplerClient::<u64>::load(manifest(u64_fields()), options(&rpc)).is_ok());
    }

    #[test]
    fn address_is_create_with_seed() {
        let rpc = rpc();
        let d = DopplerClient::<u64>::load(manifest(u64_fields()), options(&rpc)).unwrap();
        assert_eq!(
            d.program(),
            Pubkey::create_with_seed(&d.admin, "SOL/USD", &bpf_loader_upgradeable::id()).unwrap()
        );
        assert_eq!(
            d.address(),
            Pubkey::create_with_seed(&d.admin, FEED_SEED, &d.program).unwrap()
        );
    }

    #[test]
    fn one_update_is_21_cu_and_681_loaded_bytes_in_a_v1_message() {
        let rpc = rpc();
        let d = DopplerClient::<u64>::load(manifest(u64_fields()), options(&rpc)).unwrap();
        assert_eq!(d.elf().len(), 328);
        let UpdateInstruction {
            instruction,
            budget,
        } = d.update(1, &1u64).instruction();
        assert_eq!(
            budget,
            Budget {
                compute_units: 21,
                loaded_bytes: 4 * 64 + 36 + (45 + 328) + 16,
                priority_fee: 1,
                lamports: 5_000 + 1,
            }
        );
        let tx = d
            .transaction(&[instruction], &budget, Default::default())
            .unwrap();
        let VersionedMessage::V1(message) = &tx.message else {
            panic!("the SDK builds transaction v1 only");
        };
        assert_eq!(message.config.compute_unit_limit, Some(21));
        assert_eq!(message.config.loaded_accounts_data_size_limit, Some(681));
        assert_eq!(message.config.priority_fee, Some(1));
        assert_eq!(message.instructions.len(), 1);
        assert_eq!(tx.signatures.len(), 1);
        assert_eq!(priority_fee(1_000_000, 21), 21);
        assert_eq!(priority_fee(0, 21), 0);
        assert_eq!(priority_fee(u64::MAX, u32::MAX), u64::MAX);
    }

    #[test]
    fn update_and_deploy_send_over_the_v1_path() {
        let rpc = rpc_with_rent();
        let admin = Keypair::new();
        let d = DopplerClient::<u64>::load(
            Manifest {
                admin: admin.pubkey().to_bytes(),
                seed: "SOL/USD".into(),
                fields: u64_fields(),
            },
            options(&rpc),
        )
        .unwrap();
        let update = d.update(1, &1u64).send(&[&admin]).unwrap();
        assert_ne!(update, Signature::default());
        let deploy = d.deploy().send(&[&admin]).unwrap();
        assert_ne!(deploy, Signature::default());
    }

    #[test]
    fn deploy_uses_supplied_rent() {
        let rpc = rpc();
        let admin = Keypair::new();
        let d = DopplerClient::<u64>::load(
            Manifest {
                admin: admin.pubkey().to_bytes(),
                seed: "SOL/USD".into(),
                fields: u64_fields(),
            },
            options(&rpc),
        )
        .unwrap();
        let DeployInstructions { instructions, .. } = d
            .deploy()
            .with_rent(Rent::default())
            .instructions()
            .unwrap();
        assert_eq!(instructions.len(), 7);
    }

    #[test]
    fn update_round_trips_packed_through_the_wire_format() {
        let rpc = rpc();
        let d = DopplerClient::<Price>::load(manifest(price_fields()), options(&rpc)).unwrap();
        let price = Price {
            price: 17_234_000_000,
            conf: 5_000_000,
            expo: -8,
        };
        let ix = d.update(5, &price).instruction().instruction;
        assert_eq!(ix.accounts[1].pubkey, d.address());
        assert_eq!(ix.data.len(), HEADER + 20);
        let feed = read(&ix.data, d.program.as_array(), d.program.as_array(), 20).unwrap();
        assert_eq!(feed.value::<Price>(), price);
        assert_eq!(
            price_no_older_than(&feed, feed.sequence + 100, 100),
            Ok(price)
        );
    }

    #[test]
    fn sign_places_each_signature_where_the_message_wants_it() {
        let rpc = rpc_with_rent();
        let (admin, stranger) = (Keypair::new(), Keypair::new());
        let d = DopplerClient::<Price>::load(
            Manifest {
                admin: admin.pubkey().to_bytes(),
                seed: "SOL/USD".into(),
                fields: price_fields(),
            },
            options(&rpc),
        )
        .unwrap();
        let DeployInstructions {
            instructions,
            budget,
        } = d.deploy().instructions().unwrap();
        let unsigned = || {
            d.transaction(&instructions, &budget, Default::default())
                .unwrap()
        };
        let deploy = sign(unsigned(), &[&admin, &stranger]).unwrap();
        assert!(deploy
            .signatures
            .iter()
            .all(|signature| *signature != Signature::default()));
        assert!(
            matches!(sign(unsigned(), &[&stranger]), Err(Error::Missing(k)) if k == admin.pubkey())
        );
        let UpdateInstruction {
            instruction,
            budget,
        } = d
            .update(
                1,
                &Price {
                    price: 1,
                    conf: 1,
                    expo: 0,
                },
            )
            .instruction();
        assert!(matches!(
            sign(
                d.transaction(&[instruction], &budget, Default::default())
                    .unwrap(),
                &[&stranger]
            ),
            Err(Error::Missing(k)) if k == admin.pubkey()
        ));
    }

    #[test]
    fn deploy_fits_one_transaction_for_every_payload_size_and_ends_immutable_with_the_feed() {
        let rpc = rpc_with_rent();
        let d = DopplerClient::<Price>::load(manifest(price_fields()), options(&rpc)).unwrap();
        let DeployInstructions {
            instructions,
            budget,
        } = d.deploy().instructions().unwrap();
        assert_eq!(instructions.len(), 7);
        assert_eq!(instructions[5].accounts.len(), 2);
        assert_eq!(instructions[6].accounts[1].pubkey, d.address());
        assert_eq!(
            budget,
            Budget {
                compute_units: 10_080,
                loaded_bytes: 9 * 64 + 21 + 37 + 17 + 40,
                priority_fee: 11,
                lamports: 5_000 + 11,
            }
        );
        let tx = d
            .transaction(&instructions, &budget, Default::default())
            .unwrap();
        let VersionedMessage::V1(message) = &tx.message else {
            panic!("the SDK builds transaction v1 only");
        };
        assert_eq!(message.config.compute_unit_limit, Some(10_080));
        assert_eq!(
            message.config.loaded_accounts_data_size_limit,
            Some(9 * 64 + 21 + 37 + 17 + 40)
        );
        assert_eq!(message.config.priority_fee, Some(11));
        assert_eq!(message.instructions.len(), 7);
        let largest = (1..=64)
            .map(|n| generate(d.admin.as_array(), n).len())
            .max()
            .unwrap();
        let size =
            tx.message.serialize().len() + tx.signatures.len() * 64 + largest - d.elf().len();
        assert!(size <= v1::MAX_TRANSACTION_SIZE, "{size}");
    }
}
