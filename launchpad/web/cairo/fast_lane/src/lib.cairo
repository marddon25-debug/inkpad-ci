// UniFastLane, Starknet side. An Arc holder moves a UniPad token here through UniFastLaneArc, which sends TWO Hyperlane
// messages in one Arc transaction: the token's own Warp transfer of `amount` copies TO THIS CONTRACT, and an intent
// (n, copy, user, amount) to this contract's `handle`. Arc's second validator signs 27-45 s later, so:
//   - FAST: anyone holding copies (UniPad's fronter) may `front` an intent the moment it sees the Arc transaction: the
//     contract moves `amount` copies from the fronter to `user` right away and records (intent hash -> fronter);
//   - SETTLE: when the intent arrives, the contract pays `amount` of the delivered copies to the fronter who fronted
//     EXACTLY (n, copy, user, amount), or else to `user` directly.
// TRUSTLESS for the user: they are paid either by a fronter (instantly) or by this contract from the copies their own
// transfer delivered (at Hyperlane's pace). A fronter only risks its own copies (a wrong front is never repaid), and a
// bogus front never blocks the right one (records are per exact intent). No owner, no upgrade; the deployer's one
// power is naming the Arc side ONCE (set_arc_lane), which can never be changed after.
use starknet::ContractAddress;

/// Hyperlane's Cairo Bytes: `size` bytes in 16-byte big-endian words.
#[derive(Drop, Serde, Clone)]
pub struct Bytes {
    pub size: u32,
    pub data: Array<u128>,
}

#[starknet::interface]
pub trait IFastLane<T> {
    fn front(ref self: T, n: u256, copy: ContractAddress, user: ContractAddress, amount: u256);
    fn settle(ref self: T, n: u256);
    fn handle(ref self: T, origin: u32, sender: u256, message: Bytes);
    fn interchain_security_module(self: @T) -> ContractAddress;
    fn fronter_of(self: @T, n: u256, copy: ContractAddress, user: ContractAddress, amount: u256) -> ContractAddress;
    fn intent(self: @T, n: u256) -> (ContractAddress, ContractAddress, u256, u8);
    fn config(self: @T) -> (ContractAddress, ContractAddress, u32, u256);
    fn set_arc_lane(ref self: T, arc_lane: u256);
}

/// A Hyperlane Warp router (the copy is one): the router it trusts per domain.
#[starknet::interface]
pub trait IWarpRouter<T> {
    fn routers(self: @T, domain: u32) -> u256;
}

#[starknet::interface]
pub trait IErc20<T> {
    fn transfer(ref self: T, recipient: ContractAddress, amount: u256) -> bool;
    fn transfer_from(ref self: T, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool;
    fn balance_of(self: @T, account: ContractAddress) -> u256;
}

/// The key of a front: the exact intent it pays for.
pub fn front_key(n: u256, copy: ContractAddress, user: ContractAddress, amount: u256) -> felt252 {
    let mut h: Array<felt252> = array![n.low.into(), n.high.into(), copy.into(), user.into(), amount.low.into(), amount.high.into()];
    core::poseidon::poseidon_hash_span(h.span())
}

#[starknet::contract]
pub mod FastLane {
    use core::num::traits::Zero;
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_caller_address, get_contract_address};
    use super::{Bytes, IErc20Dispatcher, IErc20DispatcherTrait, IWarpRouterDispatcher, IWarpRouterDispatcherTrait, front_key};

    // intent states
    const NONE: u8 = 0;
    const PENDING: u8 = 1; // arrived, not paid yet (its copies hadn't arrived)
    const PAID: u8 = 2;

    #[storage]
    struct Storage {
        mailbox: ContractAddress,
        ism: ContractAddress,
        origin: u32,
        arc_lane: u256, // UniFastLaneArc as bytes32 (set once, see set_arc_lane)
        admin: ContractAddress, // may set arc_lane ONCE; no other power
        fronts: Map<felt252, ContractAddress>,
        i_copy: Map<u256, ContractAddress>,
        i_user: Map<u256, ContractAddress>,
        i_amount: Map<u256, u256>,
        i_state: Map<u256, u8>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Fronted: Fronted,
        Arrived: Arrived,
        Paid: Paid,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Fronted { #[key] pub n: u256, pub fronter: ContractAddress, pub copy: ContractAddress, pub user: ContractAddress, pub amount: u256 }
    #[derive(Drop, starknet::Event)]
    pub struct Arrived { #[key] pub n: u256, pub copy: ContractAddress, pub user: ContractAddress, pub amount: u256 }
    #[derive(Drop, starknet::Event)]
    pub struct Paid { #[key] pub n: u256, pub to: ContractAddress, pub fronted: bool, pub amount: u256 }

    #[constructor]
    // The Arc side's address depends on this contract's and this one's on the Arc side's, so the Arc lane is set once
    // after both exist (`set_arc_lane`, by `admin` only). Until then no intent is accepted.
    fn constructor(ref self: ContractState, mailbox: ContractAddress, ism: ContractAddress, origin: u32, admin: ContractAddress) {
        assert(!mailbox.is_zero() && !ism.is_zero() && origin != 0 && !admin.is_zero(), 'FL: bad config');
        self.mailbox.write(mailbox);
        self.ism.write(ism);
        self.origin.write(origin);
        self.admin.write(admin);
    }

    /// 16-byte words [2i, 2i+1] of a 128-byte body as one u256 (big-endian).
    fn word(m: @Bytes, i: u32) -> u256 {
        u256 { high: *m.data.at(2 * i), low: *m.data.at(2 * i + 1) }
    }
    fn addr(v: u256) -> ContractAddress {
        let f: felt252 = v.try_into().expect('FL: not an address');
        f.try_into().expect('FL: not an address')
    }

    fn try_pay(ref self: ContractState, n: u256) {
        if self.i_state.read(n) != PENDING {
            return;
        }
        let copy = self.i_copy.read(n);
        let user = self.i_user.read(n);
        let amount = self.i_amount.read(n);
        let t = IErc20Dispatcher { contract_address: copy };
        // the copies of this intent may arrive after it (two messages): wait, `settle` pays later
        if t.balance_of(get_contract_address()) < amount {
            return;
        }
        let fronter = self.fronts.read(front_key(n, copy, user, amount));
        let fronted = !fronter.is_zero();
        let to = if fronted { fronter } else { user };
        self.i_state.write(n, PAID);
        assert(t.transfer(to, amount), 'FL: transfer failed');
        self.emit(Paid { n, to, fronted, amount });
    }

    #[abi(embed_v0)]
    impl FastLaneImpl of super::IFastLane<ContractState> {
        /// Pay `user` `amount` copies now, from the caller; repaid from the delivered copies if the intent matches.
        fn front(ref self: ContractState, n: u256, copy: ContractAddress, user: ContractAddress, amount: u256) {
            assert(amount > 0 && !user.is_zero() && !copy.is_zero(), 'FL: bad front');
            // too late once the intent was paid (the user already has it)
            assert(self.i_state.read(n) != PAID, 'FL: already paid');
            let key = front_key(n, copy, user, amount);
            assert(self.fronts.read(key).is_zero(), 'FL: already fronted');
            let fronter = get_caller_address();
            self.fronts.write(key, fronter);
            let ok = IErc20Dispatcher { contract_address: copy }.transfer_from(fronter, user, amount);
            assert(ok, 'FL: front transfer failed');
            self.emit(Fronted { n, fronter, copy, user, amount });
        }

        /// Pay an intent that arrived before its copies did (anyone may call).
        fn settle(ref self: ContractState, n: u256) {
            try_pay(ref self, n);
        }

        /// Hyperlane delivery of an intent from UniFastLaneArc: body = abi.encode(n, router, copy, user, amount), 160 bytes.
        fn handle(ref self: ContractState, origin: u32, sender: u256, message: Bytes) {
            assert(get_caller_address() == self.mailbox.read(), 'FL: only the mailbox');
            let lane = self.arc_lane.read();
            assert(lane != 0 && origin == self.origin.read() && sender == lane, 'FL: unknown sender');
            assert(message.size == 160 && message.data.len() == 10, 'FL: bad intent');
            let n = word(@message, 0);
            assert(self.i_state.read(n) == NONE, 'FL: intent seen');
            let router = word(@message, 1);
            let copy = addr(word(@message, 2));
            let user = addr(word(@message, 3));
            let amount = word(@message, 4);
            // the copy must be the one the named Arc router's transfer mints: a route that NAMES another route's copy
            // (the hub lets any deployer) sends copies nowhere, and must never be paid from this lane's balance of it
            let trusted = IWarpRouterDispatcher { contract_address: copy }.routers(origin);
            assert(trusted == router, 'FL: not the copy of that route');
            self.i_copy.write(n, copy);
            self.i_user.write(n, user);
            self.i_amount.write(n, amount);
            self.i_state.write(n, PENDING);
            self.emit(Arrived { n, copy, user, amount });
            try_pay(ref self, n);
        }

        fn interchain_security_module(self: @ContractState) -> ContractAddress {
            self.ism.read()
        }

        fn fronter_of(self: @ContractState, n: u256, copy: ContractAddress, user: ContractAddress, amount: u256) -> ContractAddress {
            self.fronts.read(front_key(n, copy, user, amount))
        }

        fn intent(self: @ContractState, n: u256) -> (ContractAddress, ContractAddress, u256, u8) {
            (self.i_copy.read(n), self.i_user.read(n), self.i_amount.read(n), self.i_state.read(n))
        }

        fn config(self: @ContractState) -> (ContractAddress, ContractAddress, u32, u256) {
            (self.mailbox.read(), self.ism.read(), self.origin.read(), self.arc_lane.read())
        }

        /// Once, by the deployer's admin: the UniFastLaneArc address (bytes32). Can never be changed after.
        fn set_arc_lane(ref self: ContractState, arc_lane: u256) {
            assert(get_caller_address() == self.admin.read(), 'FL: only the admin');
            assert(self.arc_lane.read() == 0 && arc_lane != 0, 'FL: arc lane is set');
            self.arc_lane.write(arc_lane);
        }
    }
}

/// Test token (tests only): mint + ERC20 basics with allowances.
#[starknet::contract]
pub mod MockToken {
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess};
    use starknet::{ContractAddress, get_caller_address};

    #[storage]
    struct Storage {
        bal: Map<ContractAddress, u256>,
        allow: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[external(v0)]
    fn mint(ref self: ContractState, to: ContractAddress, amount: u256) {
        self.bal.write(to, self.bal.read(to) + amount);
    }
    #[external(v0)]
    fn approve(ref self: ContractState, spender: ContractAddress, amount: u256) -> bool {
        self.allow.write((get_caller_address(), spender), amount);
        true
    }
    #[external(v0)]
    fn transfer(ref self: ContractState, recipient: ContractAddress, amount: u256) -> bool {
        let me = get_caller_address();
        let b = self.bal.read(me);
        assert(b >= amount, 'balance');
        self.bal.write(me, b - amount);
        self.bal.write(recipient, self.bal.read(recipient) + amount);
        true
    }
    #[external(v0)]
    fn transfer_from(ref self: ContractState, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool {
        let spender = get_caller_address();
        let a = self.allow.read((sender, spender));
        assert(a >= amount, 'allowance');
        self.allow.write((sender, spender), a - amount);
        let b = self.bal.read(sender);
        assert(b >= amount, 'balance');
        self.bal.write(sender, b - amount);
        self.bal.write(recipient, self.bal.read(recipient) + amount);
        true
    }
    #[external(v0)]
    fn routers(self: @ContractState, domain: u32) -> u256 {
        if domain == 5042 { 0xa11ce } else { 0 } // tests: the Arc router this mock copy trusts
    }
    #[external(v0)]
    fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
        self.bal.read(account)
    }
}
