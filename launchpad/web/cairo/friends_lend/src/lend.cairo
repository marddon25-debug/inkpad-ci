// FriendsLend: a small token pool for the owner and a list of friends. No interest, no liquidation, no due date.
//
//  - SUPPLY: the owner or a friend puts a listed token in. A supplier can take back their own tokens at any time,
//    up to what is not lent out right now.
//  - BORROW: a friend locks USDC and takes tokens. The USDC is `amount x price`, at the fixed price the owner set
//    for that token (USDC base units per ONE whole token), rounded up. 100% of the price, nothing more.
//  - REPAY: bringing the tokens back releases the USDC, in proportion. Repaying everything releases every cent.
//    Borrow 1,000, repay 1,000: no interest, no fee.
//  - NOBODY, not even the owner, can take a borrower's locked USDC or a supplier's tokens. The owner can only
//    edit the friends list, set prices (new loans only; an open loan keeps the USDC it locked) and pause new
//    borrowing. Repay and withdraw can never be paused.
//
// KNOWN AND ACCEPTED (owner's choice, 2026-12-15): if a token's market price rises above the price it was borrowed
// at, the borrower can keep the tokens and leave the USDC. The pool has then, in effect, sold at the borrow price,
// and suppliers of that token cannot withdraw the lent part until it is repaid. That is why borrowing is friends-only.
use starknet::ContractAddress;

#[starknet::interface]
pub trait IERC20<T> {
    fn balance_of(self: @T, account: ContractAddress) -> u256;
    fn decimals(self: @T) -> u8;
    fn transfer(ref self: T, recipient: ContractAddress, amount: u256) -> bool;
    fn transfer_from(ref self: T, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool;
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Market {
    pub listed: bool,
    /// 10^decimals of the token
    pub unit: u256,
    /// USDC base units (6 dp) to lock per ONE whole token. 0 = borrowing closed.
    pub price: u256,
    pub total_supplied: u256,
    pub total_borrowed: u256,
    /// USDC locked against this token's open loans
    pub usdc_locked: u256,
}

#[starknet::interface]
pub trait IFriendsLend<T> {
    // ── friends ──
    fn supply(ref self: T, token: ContractAddress, amount: u256) -> u256;
    fn withdraw(ref self: T, token: ContractAddress, amount: u256);
    fn borrow(ref self: T, token: ContractAddress, amount: u256, max_usdc: u256) -> u256;
    fn repay(ref self: T, token: ContractAddress, amount: u256) -> u256;
    // ── views ──
    fn usdc(self: @T) -> ContractAddress;
    fn owner(self: @T) -> ContractAddress;
    fn pending_owner(self: @T) -> ContractAddress;
    fn is_friend(self: @T, account: ContractAddress) -> bool;
    fn borrow_paused(self: @T) -> bool;
    fn tokens(self: @T) -> Array<ContractAddress>;
    fn market(self: @T, token: ContractAddress) -> Market;
    fn supplied_of(self: @T, token: ContractAddress, account: ContractAddress) -> u256;
    /// (tokens owed, USDC locked)
    fn loan_of(self: @T, token: ContractAddress, account: ContractAddress) -> (u256, u256);
    fn quote_usdc(self: @T, token: ContractAddress, amount: u256) -> u256;
    // ── owner ──
    fn set_friend(ref self: T, account: ContractAddress, allowed: bool);
    fn set_price(ref self: T, token: ContractAddress, price: u256);
    fn set_borrow_paused(ref self: T, paused: bool);
    fn transfer_ownership(ref self: T, new_owner: ContractAddress);
    fn accept_ownership(ref self: T);
}

/// USDC to lock for `amount` of a token: amount x price / unit, rounded UP so dust can never be borrowed for free.
pub fn usdc_for(amount: u256, price: u256, unit: u256) -> u256 {
    let n = amount * price;
    let q = n / unit;
    if q * unit == n { q } else { q + 1 }
}

/// USDC released when `paid` of `debt` comes back: everything on a full repay, else the share rounded DOWN.
pub fn usdc_back(locked: u256, paid: u256, debt: u256) -> u256 {
    if paid >= debt { locked } else { locked * paid / debt }
}

#[starknet::contract]
pub mod FriendsLend {
    use core::num::traits::Zero;
    use starknet::storage::{
        Map, MutableVecTrait, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess, Vec, VecTrait,
    };
    use starknet::{ContractAddress, get_caller_address, get_contract_address};
    use super::{IERC20Dispatcher, IERC20DispatcherTrait, IFriendsLend, Market, usdc_back, usdc_for};

    #[storage]
    struct Storage {
        owner: ContractAddress,
        pending_owner: ContractAddress,
        usdc: ContractAddress,
        borrow_paused: bool,
        entered: bool,
        friend: Map<ContractAddress, bool>,
        token_list: Vec<ContractAddress>,
        listed: Map<ContractAddress, bool>,
        unit: Map<ContractAddress, u256>,
        price: Map<ContractAddress, u256>,
        total_supplied: Map<ContractAddress, u256>,
        total_borrowed: Map<ContractAddress, u256>,
        usdc_locked: Map<ContractAddress, u256>,
        supplied: Map<(ContractAddress, ContractAddress), u256>,
        debt: Map<(ContractAddress, ContractAddress), u256>,
        locked: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Supplied: Supplied,
        Withdrawn: Withdrawn,
        Borrowed: Borrowed,
        Repaid: Repaid,
        FriendSet: FriendSet,
        PriceSet: PriceSet,
        BorrowPaused: BorrowPaused,
        OwnershipOffered: OwnershipOffered,
        OwnershipTaken: OwnershipTaken,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Supplied {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub account: ContractAddress,
        pub amount: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Withdrawn {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub account: ContractAddress,
        pub amount: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Borrowed {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub account: ContractAddress,
        pub amount: u256,
        pub usdc: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Repaid {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub account: ContractAddress,
        pub amount: u256,
        pub usdc: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct FriendSet {
        #[key]
        pub account: ContractAddress,
        pub allowed: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct PriceSet {
        #[key]
        pub token: ContractAddress,
        pub price: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct BorrowPaused {
        pub paused: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct OwnershipOffered {
        pub to: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct OwnershipTaken {
        pub owner: ContractAddress,
    }

    #[constructor]
    fn constructor(ref self: ContractState, owner: ContractAddress, usdc: ContractAddress) {
        assert(owner.is_non_zero(), 'Lend: owner 0');
        assert(usdc.is_non_zero(), 'Lend: usdc 0');
        self.owner.write(owner);
        self.usdc.write(usdc);
    }

    #[abi(embed_v0)]
    impl FriendsLendImpl of IFriendsLend<ContractState> {
        fn supply(ref self: ContractState, token: ContractAddress, amount: u256) -> u256 {
            self.enter();
            let me = get_caller_address();
            assert(self.allowed(me), 'Lend: not a friend');
            assert(self.listed.read(token), 'Lend: not listed');
            assert(amount > 0, 'Lend: zero');
            // credit what really arrived, so a taxed token can never be over-credited
            let got = self.pull(token, me, amount);
            assert(got > 0, 'Lend: zero');
            self.supplied.write((token, me), self.supplied.read((token, me)) + got);
            self.total_supplied.write(token, self.total_supplied.read(token) + got);
            self.emit(Supplied { token, account: me, amount: got });
            self.leave();
            got
        }

        fn withdraw(ref self: ContractState, token: ContractAddress, amount: u256) {
            self.enter();
            let me = get_caller_address();
            assert(amount > 0, 'Lend: zero');
            let mine = self.supplied.read((token, me));
            assert(mine >= amount, 'Lend: more than supplied');
            let total = self.total_supplied.read(token);
            assert(total - self.total_borrowed.read(token) >= amount, 'Lend: lent out');
            self.supplied.write((token, me), mine - amount);
            self.total_supplied.write(token, total - amount);
            assert(IERC20Dispatcher { contract_address: token }.transfer(me, amount), 'Lend: transfer');
            self.emit(Withdrawn { token, account: me, amount });
            self.leave();
        }

        fn borrow(ref self: ContractState, token: ContractAddress, amount: u256, max_usdc: u256) -> u256 {
            self.enter();
            let me = get_caller_address();
            assert(!self.borrow_paused.read(), 'Lend: borrowing paused');
            assert(self.allowed(me), 'Lend: not a friend');
            assert(amount > 0, 'Lend: zero');
            let price = self.price.read(token);
            assert(price > 0, 'Lend: no price');
            let borrowed = self.total_borrowed.read(token);
            assert(self.total_supplied.read(token) - borrowed >= amount, 'Lend: not enough in pool');
            let need = usdc_for(amount, price, self.unit.read(token));
            assert(need <= max_usdc, 'Lend: price moved');
            // the USDC must arrive in full
            let got = self.pull(self.usdc.read(), me, need);
            assert(got == need, 'Lend: usdc short');
            self.debt.write((token, me), self.debt.read((token, me)) + amount);
            self.locked.write((token, me), self.locked.read((token, me)) + need);
            self.total_borrowed.write(token, borrowed + amount);
            self.usdc_locked.write(token, self.usdc_locked.read(token) + need);
            assert(IERC20Dispatcher { contract_address: token }.transfer(me, amount), 'Lend: transfer');
            self.emit(Borrowed { token, account: me, amount, usdc: need });
            self.leave();
            need
        }

        fn repay(ref self: ContractState, token: ContractAddress, amount: u256) -> u256 {
            self.enter();
            let me = get_caller_address();
            let debt = self.debt.read((token, me));
            assert(amount > 0, 'Lend: zero');
            assert(amount <= debt, 'Lend: more than owed');
            // only what really arrived counts as repaid
            let paid = self.pull(token, me, amount);
            assert(paid > 0, 'Lend: zero');
            let locked = self.locked.read((token, me));
            let back = usdc_back(locked, paid, debt);
            self.debt.write((token, me), debt - paid);
            self.locked.write((token, me), locked - back);
            self.total_borrowed.write(token, self.total_borrowed.read(token) - paid);
            self.usdc_locked.write(token, self.usdc_locked.read(token) - back);
            if back > 0 {
                assert(IERC20Dispatcher { contract_address: self.usdc.read() }.transfer(me, back), 'Lend: transfer');
            }
            self.emit(Repaid { token, account: me, amount: paid, usdc: back });
            self.leave();
            back
        }

        fn usdc(self: @ContractState) -> ContractAddress {
            self.usdc.read()
        }
        fn owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }
        fn pending_owner(self: @ContractState) -> ContractAddress {
            self.pending_owner.read()
        }
        fn is_friend(self: @ContractState, account: ContractAddress) -> bool {
            self.allowed(account)
        }
        fn borrow_paused(self: @ContractState) -> bool {
            self.borrow_paused.read()
        }
        fn tokens(self: @ContractState) -> Array<ContractAddress> {
            let mut out = array![];
            let n = self.token_list.len();
            let mut i = 0;
            while i != n {
                out.append(self.token_list.at(i).read());
                i += 1;
            }
            out
        }
        fn market(self: @ContractState, token: ContractAddress) -> Market {
            Market {
                listed: self.listed.read(token),
                unit: self.unit.read(token),
                price: self.price.read(token),
                total_supplied: self.total_supplied.read(token),
                total_borrowed: self.total_borrowed.read(token),
                usdc_locked: self.usdc_locked.read(token),
            }
        }
        fn supplied_of(self: @ContractState, token: ContractAddress, account: ContractAddress) -> u256 {
            self.supplied.read((token, account))
        }
        fn loan_of(self: @ContractState, token: ContractAddress, account: ContractAddress) -> (u256, u256) {
            (self.debt.read((token, account)), self.locked.read((token, account)))
        }
        fn quote_usdc(self: @ContractState, token: ContractAddress, amount: u256) -> u256 {
            let price = self.price.read(token);
            if price == 0 || amount == 0 {
                return 0;
            }
            usdc_for(amount, price, self.unit.read(token))
        }

        fn set_friend(ref self: ContractState, account: ContractAddress, allowed: bool) {
            self.only_owner();
            assert(account.is_non_zero(), 'Lend: account 0');
            self.friend.write(account, allowed);
            self.emit(FriendSet { account, allowed });
        }

        /// Lists the token on first use. `price` = USDC base units per ONE whole token; 0 closes borrowing of it.
        /// Open loans keep the USDC they locked; only new borrowing uses the new price.
        fn set_price(ref self: ContractState, token: ContractAddress, price: u256) {
            self.only_owner();
            assert(token.is_non_zero(), 'Lend: token 0');
            assert(token != self.usdc.read(), 'Lend: usdc is collateral');
            if !self.listed.read(token) {
                let d = IERC20Dispatcher { contract_address: token }.decimals();
                assert(d <= 36, 'Lend: decimals');
                let mut unit: u256 = 1;
                let mut i: u8 = 0;
                while i != d {
                    unit *= 10;
                    i += 1;
                }
                self.unit.write(token, unit);
                self.listed.write(token, true);
                self.token_list.push(token);
            }
            self.price.write(token, price);
            self.emit(PriceSet { token, price });
        }

        fn set_borrow_paused(ref self: ContractState, paused: bool) {
            self.only_owner();
            self.borrow_paused.write(paused);
            self.emit(BorrowPaused { paused });
        }

        fn transfer_ownership(ref self: ContractState, new_owner: ContractAddress) {
            self.only_owner();
            self.pending_owner.write(new_owner);
            self.emit(OwnershipOffered { to: new_owner });
        }

        fn accept_ownership(ref self: ContractState) {
            let me = get_caller_address();
            assert(me.is_non_zero() && me == self.pending_owner.read(), 'Lend: not offered');
            self.owner.write(me);
            self.pending_owner.write(Zero::zero());
            self.emit(OwnershipTaken { owner: me });
        }
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        fn only_owner(self: @ContractState) {
            assert(get_caller_address() == self.owner.read(), 'Lend: not owner');
        }
        fn allowed(self: @ContractState, account: ContractAddress) -> bool {
            account == self.owner.read() || self.friend.read(account)
        }
        fn enter(ref self: ContractState) {
            assert(!self.entered.read(), 'Lend: reentered');
            self.entered.write(true);
        }
        fn leave(ref self: ContractState) {
            self.entered.write(false);
        }
        /// transfer_from the caller and return what really arrived
        fn pull(ref self: ContractState, token: ContractAddress, from: ContractAddress, amount: u256) -> u256 {
            let t = IERC20Dispatcher { contract_address: token };
            let here = get_contract_address();
            let before = t.balance_of(here);
            assert(t.transfer_from(from, here, amount), 'Lend: transfer_from');
            t.balance_of(here) - before
        }
    }
}
