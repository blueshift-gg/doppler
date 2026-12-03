//! Rust client for Doppler feeds: `load` a manifest, `deploy` once, then `update` and `read`.

use std::{
    fmt,
    marker::PhantomData,
    time::{SystemTime, UNIX_EPOCH},
};

pub use doppler;
use doppler::{
    elf_len, feed_address, generate, payload_size, program_address, read, update_cu, update_data,
    Manifest, Pod, FEED_SEED, HEADER, PROGRAMDATA_HEADER,
};
use solana_client::{client_error::ClientError, rpc_client::RpcClient};
use solana_instruction::{AccountMeta, Instruction};
use solana_loader_v3_interface::{instruction as loader, state::UpgradeableLoaderState};
pub use solana_message::v1::TransactionConfig;
use solana_message::{v1, CompileError, VersionedMessage};
use solana_pubkey::Pubkey;
pub use solana_rent::Rent;
use solana_sdk_ids::bpf_loader_upgradeable;
use solana_signature::Signature;
use solana_signer::{Signer, SignerError};
use solana_system_interface::instruction::create_account_with_seed;
use solana_transaction::versioned::VersionedTransaction;

/// A deploy's units: three `create_account`s and the loader's `create_account` CPI at 150 each
/// (system builtin `DEFAULT_COMPUTE_UNITS`), plus four loader-v3 instructions at 2_370 each.
/// Pinned by the live tests.
const DEPLOY_CU: u32 = 4 * 150 + 4 * 2_370;
/// SIMD-0186 per-account base metadata size.
const ACCOUNT_OVERHEAD: u32 = 64;
/// Builtin and sysvar data a deploy loads: the system program (21 bytes on mainnet, 14 on devnet,
/// where a limit only needs to cover the larger), the loader, and the rent and clock sysvars.
const DEPLOY_LOADED_DATA: u32 = 21 + 37 + 17 + 40;
/// Loader-v3 program account: tag, programdata address.
const PROGRAM_ACCOUNT_LEN: u32 = 4 + 32;
/// The buffer lives only inside the deploy transaction, so one seed serves every deploy.
const BUFFER_SEED: &str = "buf";

#[derive(Debug)]
pub enum Error {
    Doppler(doppler::Error),
    Rpc(ClientError),
    Compile(CompileError),
    Payload { manifest: usize, value: usize },
    WrongAdmin { expected: Pubkey, actual: Pubkey },
    Sign(SignerError),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Doppler(e) => e.fmt(f),
            Error::Rpc(e) => e.fmt(f),
            Error::Compile(e) => e.fmt(f),
            Error::Payload { manifest, value } => {
                write!(
                    f,
                    "the manifest payload is {manifest} bytes, the value type is {value}"
                )
            }
            Error::WrongAdmin { expected, actual } => {
                write!(f, "expected admin {expected}, got {actual}")
            }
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
            Error::Sign(e) => Some(e),
            Error::Payload { .. } | Error::WrongAdmin { .. } => None,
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

impl From<SignerError> for Error {
    fn from(e: SignerError) -> Self {
        Error::Sign(e)
    }
}

/// RPC client and V1 priority fee (total lamports for the transaction).
#[derive(Clone, Copy)]
pub struct SendOptions<'a> {
    pub rpc: &'a RpcClient,
    pub priority_fee: u64,
}

impl<'a> SendOptions<'a> {
    /// Options with zero priority fee.
    #[must_use]
    pub const fn new(rpc: &'a RpcClient) -> Self {
        Self {
            rpc,
            priority_fee: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reading<T> {
    pub sequence: u64,
    pub value: T,
}

/// The raw update instruction, which the admin signs, and its V1 transaction config.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateInstruction {
    pub instruction: Instruction,
    pub config: TransactionConfig,
}

/// The raw deploy instructions and their V1 transaction config: create and fill the buffer, create
/// the program, deploy it immutable, create the feed. The admin pays and is the only signer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployInstructions {
    pub instructions: Vec<Instruction>,
    pub config: TransactionConfig,
}

fn tx_config(compute_units: u32, loaded_bytes: u32, priority_fee: u64) -> TransactionConfig {
    let config = TransactionConfig::empty()
        .with_compute_unit_limit(compute_units)
        .with_loaded_accounts_data_size_limit(loaded_bytes);
    if priority_fee > 0 {
        config.with_priority_fee(priority_fee)
    } else {
        config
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
    ///
    /// # Errors
    ///
    /// Returns [`Error::Doppler`] if the manifest schema or seed is invalid, or
    /// [`Error::Payload`] if `size_of::<T>()` does not match the manifest payload size.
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
    #[must_use]
    pub fn address(&self) -> Pubkey {
        Pubkey::from(feed_address(self.admin.as_array(), self.program.as_array()))
    }

    /// `create_with_seed(admin, seed, loader)`.
    #[must_use]
    pub fn program(&self) -> Pubkey {
        self.program
    }

    #[must_use]
    pub fn deploy(&self) -> Deploy<'_, T> {
        Deploy {
            doppler: self,
            rent: (),
            priority_fee: self.options.priority_fee,
        }
    }

    /// `sequence` is any strictly increasing u64; unix milliseconds, `now_ms()`, is the convention.
    #[must_use]
    pub fn update(&self, sequence: u64, value: &T) -> Update<'_, T> {
        Update {
            doppler: self,
            sequence,
            value: *value,
            priority_fee: self.options.priority_fee,
        }
    }

    /// Fetch and decode the current feed account from RPC.
    ///
    /// # Errors
    ///
    /// Returns [`Error::Rpc`] on transport failure or [`Error::Doppler`] if the account owner or
    /// size does not match the manifest.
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

    fn expect_admin(&self, admin: &dyn Signer) -> Result<(), Error> {
        let actual = admin.try_pubkey()?;
        if actual != self.admin {
            return Err(Error::WrongAdmin {
                expected: self.admin,
                actual,
            });
        }
        Ok(())
    }

    fn send(
        &self,
        instructions: &[Instruction],
        config: TransactionConfig,
        admin: &dyn Signer,
    ) -> Result<Signature, Error> {
        let blockhash = self.options.rpc.get_latest_blockhash()?;
        let message =
            v1::Message::try_compile_with_config(&self.admin, instructions, blockhash, config)?;
        let tx = VersionedTransaction::try_new(VersionedMessage::V1(message), &[admin])?;
        if tx.signatures[0] == Signature::default() {
            return Err(Error::Sign(SignerError::NotEnoughSigners));
        }
        Ok(self.options.rpc.send_and_confirm_transaction(&tx)?)
    }
}

pub struct Update<'a, T> {
    doppler: &'a DopplerClient<'a, T>,
    sequence: u64,
    value: T,
    priority_fee: u64,
}

impl<T: Pod> Update<'_, T> {
    /// Override the total V1 priority fee in lamports for this update.
    #[must_use]
    pub const fn with_priority_fee(mut self, priority_fee: u64) -> Self {
        self.priority_fee = priority_fee;
        self
    }

    /// The raw instruction and its V1 transaction config, for your own transaction.
    #[must_use]
    pub fn instruction(&self) -> UpdateInstruction {
        let d = self.doppler;
        // Accounts loaded: admin (payer), program, programdata, feed.
        let loaded_bytes = 4 * ACCOUNT_OVERHEAD
            + PROGRAM_ACCOUNT_LEN
            + (PROGRAMDATA_HEADER + elf_len(size_of::<T>())) as u32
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
            config: tx_config(update_cu(size_of::<T>()), loaded_bytes, self.priority_fee),
        }
    }

    /// Exact V1 limits, signed by the admin, who pays, confirmed.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongAdmin`] if `admin` is not the feed's admin, [`Error::Sign`] on
    /// signing failure, [`Error::Compile`] on message compilation failure, or [`Error::Rpc`] on
    /// submission failure.
    pub fn send(&self, admin: &dyn Signer) -> Result<Signature, Error> {
        self.doppler.expect_admin(admin)?;
        let UpdateInstruction {
            instruction,
            config,
        } = self.instruction();
        self.doppler.send(&[instruction], config, admin)
    }
}

pub struct Deploy<'a, T, R = ()> {
    doppler: &'a DopplerClient<'a, T>,
    rent: R,
    priority_fee: u64,
}

impl<T: Pod> Deploy<'_, T, ()> {
    /// The raw instructions and their V1 transaction config, fetching exact rent-exempt minimums
    /// from RPC.
    ///
    /// The program and the buffer are seeded accounts of the admin, so nothing but the admin
    /// signs. Call [`Deploy::with_rent`] first for an infallible offline variant.
    ///
    /// # Errors
    ///
    /// Returns [`Error::Rpc`] if fetching rent-exempt minimum balances fails.
    pub fn instructions(&self) -> Result<DeployInstructions, Error> {
        let rpc = self.doppler.options.rpc;
        let buffer_len = UpgradeableLoaderState::size_of_buffer(elf_len(size_of::<T>()));
        let program_len = UpgradeableLoaderState::size_of_program();
        let feed_len = HEADER + size_of::<T>();
        Ok(self.build_instructions(
            rpc.get_minimum_balance_for_rent_exemption(buffer_len)?,
            rpc.get_minimum_balance_for_rent_exemption(program_len)?,
            rpc.get_minimum_balance_for_rent_exemption(feed_len)?,
        ))
    }

    /// Exact V1 limits, one transaction: writes the program, deploys it immutable, and creates the
    /// feed account. The admin signs and pays.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongAdmin`] if `admin` is not the feed's admin, [`Error::Sign`] on
    /// signing failure, [`Error::Compile`] on message compilation failure, or [`Error::Rpc`] on
    /// RPC or submission failure.
    pub fn send(&self, admin: &dyn Signer) -> Result<Signature, Error> {
        self.doppler.expect_admin(admin)?;
        let DeployInstructions {
            instructions,
            config,
        } = self.instructions()?;
        self.doppler.send(&instructions, config, admin)
    }
}

impl<T: Pod> Deploy<'_, T, Rent> {
    /// The raw instructions and their V1 transaction config using the configured [`Rent`], with no
    /// RPC calls.
    ///
    /// The program and the buffer are seeded accounts of the admin, so nothing but the admin
    /// signs.
    ///
    /// # Panics
    ///
    /// Panics if [`Rent::minimum_balance`] overflows for the configured rent rate.
    #[must_use]
    pub fn instructions(&self) -> DeployInstructions {
        let buffer_len = UpgradeableLoaderState::size_of_buffer(elf_len(size_of::<T>()));
        let program_len = UpgradeableLoaderState::size_of_program();
        let feed_len = HEADER + size_of::<T>();
        self.build_instructions(
            self.rent.minimum_balance(buffer_len),
            self.rent.minimum_balance(program_len),
            self.rent.minimum_balance(feed_len),
        )
    }

    /// Exact V1 limits, one transaction using the configured [`Rent`]: writes the program, deploys
    /// it immutable, and creates the feed account. The admin signs and pays.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WrongAdmin`] if `admin` is not the feed's admin, [`Error::Sign`] on
    /// signing failure, [`Error::Compile`] on message compilation failure, or [`Error::Rpc`] on
    /// submission failure.
    pub fn send(&self, admin: &dyn Signer) -> Result<Signature, Error> {
        self.doppler.expect_admin(admin)?;
        let DeployInstructions {
            instructions,
            config,
        } = self.instructions();
        self.doppler.send(&instructions, config, admin)
    }
}

impl<'a, T: Pod, R> Deploy<'a, T, R> {
    /// Use an explicit [`Rent`] instead of querying RPC for rent-exempt minimums.
    ///
    /// Makes [`Deploy::instructions`] infallible and offline, and skips rent RPC calls on
    /// [`Deploy::send`].
    #[must_use]
    pub fn with_rent(self, rent: Rent) -> Deploy<'a, T, Rent> {
        Deploy {
            doppler: self.doppler,
            rent,
            priority_fee: self.priority_fee,
        }
    }

    /// Override the total V1 priority fee in lamports for this deploy.
    #[must_use]
    pub const fn with_priority_fee(mut self, priority_fee: u64) -> Self {
        self.priority_fee = priority_fee;
        self
    }

    fn build_instructions(
        &self,
        buffer_lamports: u64,
        program_lamports: u64,
        feed_lamports: u64,
    ) -> DeployInstructions {
        let d = self.doppler;
        let elf = d.elf();
        let elf_len = elf.len();
        let loader = bpf_loader_upgradeable::id();
        let buffer =
            Pubkey::create_with_seed(&d.admin, BUFFER_SEED, &loader).expect("a short seed");
        let buffer_len = UpgradeableLoaderState::size_of_buffer(elf_len);
        let mut instructions = vec![create_account_with_seed(
            &d.admin,
            &buffer,
            &d.admin,
            BUFFER_SEED,
            buffer_lamports,
            buffer_len as u64,
            &loader,
        )];
        instructions.extend(
            loader::create_buffer(&d.admin, &buffer, &d.admin, 0, elf_len)
                .expect("loader instruction")
                .pop(),
        );
        instructions.push(loader::write(&buffer, &d.admin, 0, elf));
        let program_len = UpgradeableLoaderState::size_of_program();
        instructions.push(create_account_with_seed(
            &d.admin,
            &d.program,
            &d.admin,
            &d.manifest.seed,
            program_lamports,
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
        let space = HEADER + size_of::<T>();
        instructions.push(create_account_with_seed(
            &d.admin,
            &d.address(),
            &d.admin,
            FEED_SEED,
            feed_lamports,
            space as u64,
            &d.program,
        ));
        // Accounts loaded: admin (payer), buffer, program, programdata, feed, system, loader,
        // rent sysvar, clock sysvar.
        DeployInstructions {
            instructions,
            config: tx_config(
                DEPLOY_CU,
                9 * ACCOUNT_OVERHEAD + DEPLOY_LOADED_DATA,
                self.priority_fee,
            ),
        }
    }
}

#[must_use]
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
    use solana_keypair::Keypair;
    use solana_signer::Signer;
    use solana_transaction::versioned::TransactionVersion;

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
            priority_fee: 1_000,
        }
    }

    fn rpc() -> RpcClient {
        RpcClient::new("http://localhost:8899")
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
    fn one_update_is_21_cu_and_681_bytes() {
        let rpc = rpc();
        let d = DopplerClient::<u64>::load(manifest(u64_fields()), options(&rpc)).unwrap();
        assert_eq!(d.elf().len(), 328);
        let UpdateInstruction { config, .. } = d.update(1, &1u64).instruction();
        assert_eq!(
            config,
            TransactionConfig::empty()
                .with_compute_unit_limit(21)
                .with_loaded_accounts_data_size_limit(4 * 64 + 36 + (45 + 328) + 16)
                .with_priority_fee(1_000)
        );

        let boosted = d.update(1, &1u64).with_priority_fee(5_000).instruction();
        assert_eq!(
            boosted.config,
            TransactionConfig::empty()
                .with_compute_unit_limit(21)
                .with_loaded_accounts_data_size_limit(681)
                .with_priority_fee(5_000)
        );

        let zero_override = d.update(1, &1u64).with_priority_fee(0).instruction();
        assert_eq!(
            zero_override.config,
            TransactionConfig::empty()
                .with_compute_unit_limit(21)
                .with_loaded_accounts_data_size_limit(681)
        );

        let free =
            DopplerClient::<u64>::load(manifest(u64_fields()), SendOptions::new(&rpc)).unwrap();
        assert_eq!(
            free.update(1, &1u64).instruction().config,
            TransactionConfig::empty()
                .with_compute_unit_limit(21)
                .with_loaded_accounts_data_size_limit(681)
        );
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
    fn send_rejects_wrong_signer_before_rpc_and_signs_valid_v1_transaction() {
        let rpc = rpc();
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
        let rent = Rent::with_lamports_per_byte(2_575);
        let DeployInstructions {
            instructions,
            config,
        } = d.deploy().with_rent(rent.clone()).instructions();

        let message = v1::Message::try_compile_with_config(
            &d.admin,
            &instructions,
            Default::default(),
            config,
        )
        .unwrap();
        let signer: &dyn Signer = &admin;
        let deploy =
            VersionedTransaction::try_new(VersionedMessage::V1(message), &[signer]).unwrap();
        assert_eq!(deploy.version(), TransactionVersion::Number(1));
        assert_eq!(deploy.message.serialize()[0], v1::V1_PREFIX);
        assert_eq!(deploy.signatures.len(), 1);
        assert_ne!(deploy.signatures[0], Signature::default());
        assert!(deploy.sanitize().is_ok());

        let expected = admin.pubkey();
        let actual = stranger.pubkey();
        let boxed: Box<dyn Signer> = Box::new(stranger);
        assert!(matches!(
            d.deploy().send(&boxed),
            Err(Error::WrongAdmin { expected: e, actual: a }) if e == expected && a == actual
        ));
        assert!(matches!(
            d.deploy().with_rent(rent).send(boxed.as_ref()),
            Err(Error::WrongAdmin { expected: e, actual: a }) if e == expected && a == actual
        ));
        let err = d
            .update(
                1,
                &Price {
                    price: 1,
                    conf: 1,
                    expo: 0,
                },
            )
            .send(&boxed)
            .unwrap_err();
        assert!(matches!(
            err,
            Error::WrongAdmin { expected: e, actual: a } if e == expected && a == actual
        ));
        assert_eq!(
            err.to_string(),
            format!("expected admin {expected}, got {actual}")
        );
    }

    /// Read the `lamports` u64 from a `SystemInstruction::CreateAccountWithSeed` instruction.
    fn create_with_seed_lamports(ix: &Instruction) -> u64 {
        let seed_len = u64::from_le_bytes(ix.data[36..44].try_into().unwrap()) as usize;
        let start = 44 + seed_len;
        u64::from_le_bytes(ix.data[start..start + 8].try_into().unwrap())
    }

    #[test]
    fn deploy_fits_one_v1_transaction_for_every_payload_size_and_ends_immutable_with_the_feed() {
        let rpc = rpc();
        let d = DopplerClient::<Price>::load(manifest(price_fields()), options(&rpc)).unwrap();
        let rent = Rent::with_lamports_per_byte(2_575);
        let DeployInstructions {
            instructions,
            config,
        } = d.deploy().with_rent(rent.clone()).instructions();
        assert_eq!(instructions.len(), 7);
        assert_eq!(
            create_with_seed_lamports(&instructions[0]),
            rent.minimum_balance(UpgradeableLoaderState::size_of_buffer(d.elf().len()))
        );
        assert_eq!(
            create_with_seed_lamports(&instructions[3]),
            rent.minimum_balance(UpgradeableLoaderState::size_of_program())
        );
        assert_eq!(instructions[5].accounts.len(), 2);
        assert_eq!(instructions[6].accounts[1].pubkey, d.address());
        assert_eq!(
            create_with_seed_lamports(&instructions[6]),
            rent.minimum_balance(HEADER + Price::SIZE)
        );
        assert_eq!(
            config,
            TransactionConfig::empty()
                .with_compute_unit_limit(10_080)
                .with_loaded_accounts_data_size_limit(9 * 64 + 21 + 37 + 17 + 40)
                .with_priority_fee(1_000)
        );
        let a = d
            .deploy()
            .with_rent(rent.clone())
            .with_priority_fee(5_000)
            .instructions();
        let b = d
            .deploy()
            .with_priority_fee(5_000)
            .with_rent(rent)
            .instructions();
        assert_eq!(a, b);
        assert_eq!(
            a.config,
            TransactionConfig::empty()
                .with_compute_unit_limit(10_080)
                .with_loaded_accounts_data_size_limit(9 * 64 + 21 + 37 + 17 + 40)
                .with_priority_fee(5_000)
        );
        let message = v1::Message::try_compile_with_config(
            &d.admin,
            &instructions,
            Default::default(),
            config,
        )
        .unwrap();
        let largest = (1..=64)
            .map(|n| generate(d.admin.as_array(), n).len())
            .max()
            .unwrap();
        let size = message.serialize().len() + v1::SIGNATURE_SIZE + largest - d.elf().len();
        assert!(size <= v1::MAX_TRANSACTION_SIZE, "{size}");
    }
}
