//! StarkPadToken: the token a StarkPad launch creates.
//!
//! A fixed-supply ERC20 (OpenZeppelin component) with no owner, no mint after construction and no
//! upgrade, plus two things a launch needs:
//!
//! * Launch protection (anti-snipe). For `protect_secs` after the launch, tokens arriving in an
//!   ordinary wallet are limited: at most `max_tx` per wallet per block (all of that block's buys
//!   together), and the wallet may not end up holding more than `max_wallet`. Not limited: what
//!   the creator sends (the launch's allocations), the locker, and tokens arriving at the pool
//!   (selling), the Ekubo router or an aggregator's exchange (pass-through hops: what they hand on
//!   to a wallet is checked), the creator, the locker, StarkPad's fee wallet, or burned. After the
//!   window the token is a plain ERC20 forever.
//!
//! * Holder rewards. Anyone may `deposit_rewards` in the token's reward asset (the launch's quote,
//!   e.g. STRK). A deposit is not paid at once: it streams to holders over REWARD_PERIOD, pro rata
//!   to what each holds while it streams, so buying just before a deposit and selling right after
//!   earns next to nothing. Holders `claim` whenever they like. The pool (Ekubo core), the
//!   position manager, the router, aggregator exchanges, the locker, burned tokens and the token
//!   itself hold tokens but earn nothing. Accounting is the standard reward-per-share accumulator,
//!   brought up to date and settled before every balance change.

#[starknet::interface]
pub trait IStarkPadToken<TState> {
    fn reward_token(self: @TState) -> starknet::ContractAddress;
    fn locker(self: @TState) -> starknet::ContractAddress;
    fn creator(self: @TState) -> starknet::ContractAddress;
    /// (launched_at, protect_until, max_wallet, max_tx), timestamps in seconds.
    fn protection(self: @TState) -> (u64, u64, u256, u256);
    fn is_excluded(self: @TState, account: starknet::ContractAddress) -> bool;
    fn eligible_supply(self: @TState) -> u256;
    fn claimable(self: @TState, account: starknet::ContractAddress) -> u256;
    /// (total deposited, total claimed, held back: streamed while nobody eligible held tokens)
    fn reward_totals(self: @TState) -> (u256, u256, u256);
    /// (reward per second, scaled by 2^128; when the current stream ends)
    fn reward_stream(self: @TState) -> (u256, u64);
    fn deposit_rewards(ref self: TState, amount: u256);
    fn claim(ref self: TState) -> u256;
    /// Pays `account`'s rewards to `account` (anyone may trigger it; the funds only go to them).
    fn claim_for(ref self: TState, account: starknet::ContractAddress) -> u256;
}

#[starknet::contract]
pub mod StarkPadToken {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_token::erc20::{DefaultConfig, ERC20Component};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{
        ContractAddress, get_block_number, get_block_timestamp, get_caller_address,
        get_contract_address,
    };

    component!(path: ERC20Component, storage: erc20, event: ERC20Event);

    #[abi(embed_v0)]
    impl ERC20MixinImpl = ERC20Component::ERC20MixinImpl<ContractState>;
    impl ERC20InternalImpl = ERC20Component::InternalImpl<ContractState>;

    /// Reward per share is kept scaled by 2^128.
    const MAG: u256 = 0x100000000000000000000000000000000;
    const MAX_PROTECT_SECS: u64 = 3600;
    /// How long one deposit streams to holders.
    pub const REWARD_PERIOD: u64 = 86400;
    const DEAD: felt252 = 0xdead;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
        creator: ContractAddress,
        reward_token: ContractAddress,
        locker: ContractAddress,
        core: ContractAddress,
        router: ContractAddress,
        launched_at: u64,
        protect_until: u64,
        max_wallet: u256,
        max_tx: u256,
        /// Not limited as a recipient during the window (pass-through exchanges, the fee wallet).
        exempt_to: Map<ContractAddress, bool>,
        /// Per-wallet buys in the current block, for the cumulative max_tx.
        buy_block: Map<ContractAddress, u64>,
        bought_in_block: Map<ContractAddress, u256>,
        excluded: Map<ContractAddress, bool>,
        eligible_supply: u256,
        per_share: u256,
        paid_per_share: Map<ContractAddress, u256>,
        pending: Map<ContractAddress, u256>,
        reward_rate: u256, // per second, scaled by MAG
        period_finish: u64,
        last_update: u64,
        deposited: u256,
        claimed: u256,
        unshared: u256,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
        RewardsDeposited: RewardsDeposited,
        RewardsClaimed: RewardsClaimed,
    }

    #[derive(Drop, starknet::Event)]
    struct RewardsDeposited {
        #[key]
        from: ContractAddress,
        amount: u256,
        period_finish: u64,
    }

    #[derive(Drop, starknet::Event)]
    struct RewardsClaimed {
        #[key]
        account: ContractAddress,
        amount: u256,
    }

    pub mod Errors {
        pub const MAX_TX: felt252 = 'StarkPad: max buy at launch';
        pub const MAX_WALLET: felt252 = 'StarkPad: max wallet at launch';
        pub const BAD_PROTECTION: felt252 = 'StarkPad: bad protection';
        pub const ZERO: felt252 = 'StarkPad: zero address';
        pub const REWARD_TRANSFER: felt252 = 'StarkPad: reward transfer';
    }

    /// `max_wallet_bps` / `max_tx_bps`: of the supply, 1-10000 (ignored when `protect_secs` is 0).
    /// `pass_through`: aggregator exchanges (not limited as recipients, earn no rewards);
    /// `exempt`: other recipients not limited during the window (StarkPad's fee wallet).
    #[constructor]
    fn constructor(
        ref self: ContractState,
        name: ByteArray,
        symbol: ByteArray,
        supply: u256,
        creator: ContractAddress,
        reward_token: ContractAddress,
        locker: ContractAddress,
        core: ContractAddress,
        positions: ContractAddress,
        router: ContractAddress,
        protect_secs: u64,
        max_wallet_bps: u16,
        max_tx_bps: u16,
        pass_through: Span<ContractAddress>,
        exempt: Span<ContractAddress>,
    ) {
        assert(!creator.is_zero() && !reward_token.is_zero() && !locker.is_zero(), Errors::ZERO);
        assert(!core.is_zero() && !positions.is_zero() && !router.is_zero(), Errors::ZERO);
        assert(protect_secs <= MAX_PROTECT_SECS, Errors::BAD_PROTECTION);
        if protect_secs > 0 {
            assert(max_wallet_bps >= 1 && max_wallet_bps <= 10000, Errors::BAD_PROTECTION);
            assert(max_tx_bps >= 1 && max_tx_bps <= max_wallet_bps, Errors::BAD_PROTECTION);
        }
        self.erc20.initializer(name, symbol);
        self.creator.write(creator);
        self.reward_token.write(reward_token);
        self.locker.write(locker);
        self.core.write(core);
        self.router.write(router);
        let now = get_block_timestamp();
        self.launched_at.write(now);
        self.protect_until.write(now + protect_secs);
        self.last_update.write(now);
        self.max_wallet.write(supply * max_wallet_bps.into() / 10000);
        self.max_tx.write(supply * max_tx_bps.into() / 10000);
        // Holding but never earning: the pool, the position manager, the router, the locker,
        // burned tokens, this contract, and aggregator exchanges (all pass-through holders).
        self.excluded.write(core, true);
        self.excluded.write(positions, true);
        self.excluded.write(router, true);
        self.excluded.write(locker, true);
        self.excluded.write(DEAD.try_into().unwrap(), true);
        self.excluded.write(get_contract_address(), true);
        for a in pass_through {
            self.excluded.write(*a, true);
            self.exempt_to.write(*a, true);
        }
        for a in exempt {
            self.exempt_to.write(*a, true);
        }
        // The whole supply to the creator (counted as eligible in the transfer hook).
        self.erc20.mint(creator, supply);
    }

    impl ERC20HooksImpl of ERC20Component::ERC20HooksTrait<ContractState> {
        fn before_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            let mut c = self.get_contract_mut();
            // The stream up to now (on the old eligible supply), then rewards earned on the old
            // balances.
            c._update();
            if !from.is_zero() {
                c._settle(from);
            }
            if !recipient.is_zero() {
                c._settle(recipient);
            }
            c._check_protection(from, recipient, amount);
        }

        fn after_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            let mut c = self.get_contract_mut();
            let from_counts = !from.is_zero() && !c.excluded.read(from);
            let to_counts = !recipient.is_zero() && !c.excluded.read(recipient);
            if from_counts && !to_counts {
                c.eligible_supply.write(c.eligible_supply.read() - amount);
            } else if to_counts && !from_counts {
                c.eligible_supply.write(c.eligible_supply.read() + amount);
            }
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        /// (per_share, unshared) as of now, without writing.
        fn _accrued(self: @ContractState) -> (u256, u256) {
            let finish = self.period_finish.read();
            let last = self.last_update.read();
            let now = get_block_timestamp();
            let end = if now < finish {
                now
            } else {
                finish
            };
            let per_share = self.per_share.read();
            let unshared = self.unshared.read();
            if end <= last {
                return (per_share, unshared);
            }
            let streamed = (end - last).into() * self.reward_rate.read();
            let eligible = self.eligible_supply.read();
            if eligible == 0 {
                (per_share, unshared + streamed / MAG)
            } else {
                (per_share + streamed / eligible, unshared)
            }
        }

        fn _update(ref self: ContractState) {
            let (per_share, unshared) = self._accrued();
            self.per_share.write(per_share);
            self.unshared.write(unshared);
            let now = get_block_timestamp();
            if now > self.last_update.read() {
                self.last_update.write(now);
            }
        }

        fn _earned(self: @ContractState, account: ContractAddress, per_share: u256) -> u256 {
            if self.excluded.read(account) {
                return 0;
            }
            let delta = per_share - self.paid_per_share.read(account);
            if delta == 0 {
                return 0;
            }
            delta * self.erc20.ERC20_balances.read(account) / MAG
        }

        fn _settle(ref self: ContractState, account: ContractAddress) {
            let per_share = self.per_share.read();
            let owed = self._earned(account, per_share);
            if owed > 0 {
                self.pending.write(account, self.pending.read(account) + owed);
            }
            self.paid_per_share.write(account, per_share);
        }

        fn _check_protection(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256,
        ) {
            if get_block_timestamp() >= self.protect_until.read() {
                return;
            }
            // Not limited: minting, the creator's own launch transfers, the locker.
            if from.is_zero() || from == self.creator.read() || from == self.locker.read() {
                return;
            }
            // Not limited: selling into the pool, pass-through hops (the router, aggregator
            // exchanges: what leaves them for a wallet is checked), the creator, the locker,
            // StarkPad's fee wallet, burning.
            if to == self.core.read() || to == self.router.read() || self.exempt_to.read(to)
                || to == self.creator.read() || to == self.locker.read()
                || to == DEAD.try_into().unwrap() || to == get_contract_address() {
                return;
            }
            // Everything a wallet receives in one block counts together toward max_tx.
            let block = get_block_number();
            let so_far = if self.buy_block.read(to) == block {
                self.bought_in_block.read(to)
            } else {
                0
            };
            let total = so_far + amount;
            assert(total <= self.max_tx.read(), Errors::MAX_TX);
            self.buy_block.write(to, block);
            self.bought_in_block.write(to, total);
            let after = self.erc20.ERC20_balances.read(to) + amount;
            assert(after <= self.max_wallet.read(), Errors::MAX_WALLET);
        }

        fn _pay(ref self: ContractState, account: ContractAddress) -> u256 {
            self._update();
            self._settle(account);
            let amount = self.pending.read(account);
            if amount == 0 {
                return 0;
            }
            self.pending.write(account, 0);
            self.claimed.write(self.claimed.read() + amount);
            let ok = IERC20Dispatcher { contract_address: self.reward_token.read() }
                .transfer(account, amount);
            assert(ok, Errors::REWARD_TRANSFER);
            self.emit(RewardsClaimed { account, amount });
            amount
        }
    }

    #[abi(embed_v0)]
    impl StarkPadTokenImpl of super::IStarkPadToken<ContractState> {
        fn reward_token(self: @ContractState) -> ContractAddress {
            self.reward_token.read()
        }
        fn locker(self: @ContractState) -> ContractAddress {
            self.locker.read()
        }
        fn creator(self: @ContractState) -> ContractAddress {
            self.creator.read()
        }
        fn protection(self: @ContractState) -> (u64, u64, u256, u256) {
            (
                self.launched_at.read(),
                self.protect_until.read(),
                self.max_wallet.read(),
                self.max_tx.read(),
            )
        }
        fn is_excluded(self: @ContractState, account: ContractAddress) -> bool {
            self.excluded.read(account)
        }
        fn eligible_supply(self: @ContractState) -> u256 {
            self.eligible_supply.read()
        }
        fn claimable(self: @ContractState, account: ContractAddress) -> u256 {
            let (per_share, _) = self._accrued();
            self.pending.read(account) + self._earned(account, per_share)
        }
        fn reward_totals(self: @ContractState) -> (u256, u256, u256) {
            let (_, unshared) = self._accrued();
            (self.deposited.read(), self.claimed.read(), unshared)
        }
        fn reward_stream(self: @ContractState) -> (u256, u64) {
            (self.reward_rate.read(), self.period_finish.read())
        }

        fn deposit_rewards(ref self: ContractState, amount: u256) {
            if amount == 0 {
                return;
            }
            let from = get_caller_address();
            let ok = IERC20Dispatcher { contract_address: self.reward_token.read() }
                .transfer_from(from, get_contract_address(), amount);
            assert(ok, Errors::REWARD_TRANSFER);
            self.deposited.write(self.deposited.read() + amount);
            self._update();
            // A new stream over REWARD_PERIOD: this deposit, what is left of the running one, and
            // anything held back while nobody eligible held tokens.
            let now = get_block_timestamp();
            let finish = self.period_finish.read();
            let leftover = if now < finish {
                (finish - now).into() * self.reward_rate.read()
            } else {
                0
            };
            let total = amount * MAG + leftover + self.unshared.read() * MAG;
            self.unshared.write(0);
            self.reward_rate.write(total / REWARD_PERIOD.into());
            let new_finish = now + REWARD_PERIOD;
            self.period_finish.write(new_finish);
            self.last_update.write(now);
            self.emit(RewardsDeposited { from, amount, period_finish: new_finish });
        }

        fn claim(ref self: ContractState) -> u256 {
            self._pay(get_caller_address())
        }

        fn claim_for(ref self: ContractState, account: ContractAddress) -> u256 {
            self._pay(account)
        }
    }
}
