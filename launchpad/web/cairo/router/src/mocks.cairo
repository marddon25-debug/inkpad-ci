//! Review-only mocks (NOT part of the deployable router).

use starknet::ContractAddress;

#[starknet::interface]
pub trait IMint<T> {
    fn mint(ref self: T, to: ContractAddress, amount: u256);
}

/// Plain ERC20 with snake_case AND camelCase entrypoints (attacker-owned throwaway token).
#[starknet::contract]
pub mod MockToken {
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess};
    use starknet::{ContractAddress, get_caller_address};

    #[storage]
    struct Storage {
        balances: Map<ContractAddress, u256>,
        allowances: Map<(ContractAddress, ContractAddress), u256>,
    }

    fn move_(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256) {
        let b = self.balances.read(from);
        assert(b >= amount, 'MOCK: insufficient balance');
        self.balances.write(from, b - amount);
        self.balances.write(to, self.balances.read(to) + amount);
    }

    fn spend(ref self: ContractState, owner: ContractAddress, amount: u256) {
        let spender = get_caller_address();
        let a = self.allowances.read((owner, spender));
        assert(a >= amount, 'MOCK: insufficient allowance');
        self.allowances.write((owner, spender), a - amount);
    }

    #[external(v0)]
    fn mint(ref self: ContractState, to: ContractAddress, amount: u256) {
        self.balances.write(to, self.balances.read(to) + amount);
    }
    #[external(v0)]
    fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
        self.balances.read(account)
    }
    #[external(v0)]
    fn balanceOf(self: @ContractState, account: ContractAddress) -> u256 {
        self.balances.read(account)
    }
    #[external(v0)]
    fn allowance(self: @ContractState, owner: ContractAddress, spender: ContractAddress) -> u256 {
        self.allowances.read((owner, spender))
    }
    #[external(v0)]
    fn transfer(ref self: ContractState, recipient: ContractAddress, amount: u256) -> bool {
        move_(ref self, get_caller_address(), recipient, amount);
        true
    }
    #[external(v0)]
    fn transfer_from(ref self: ContractState, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool {
        spend(ref self, sender, amount);
        move_(ref self, sender, recipient, amount);
        true
    }
    #[external(v0)]
    fn transferFrom(ref self: ContractState, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool {
        spend(ref self, sender, amount);
        move_(ref self, sender, recipient, amount);
        true
    }
    #[external(v0)]
    fn approve(ref self: ContractState, spender: ContractAddress, amount: u256) -> bool {
        self.allowances.write((get_caller_address(), spender), amount);
        true
    }
}

/// ERC20 exposing ONLY the camelCase reads/pulls (balanceOf / transferFrom), like a Cairo-0
/// token: this is exactly the surface Ekubo Core and AVNU use.
#[starknet::contract]
pub mod CamelToken {
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess};
    use starknet::{ContractAddress, get_caller_address};

    #[storage]
    struct Storage {
        balances: Map<ContractAddress, u256>,
        allowances: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[external(v0)]
    fn mint(ref self: ContractState, to: ContractAddress, amount: u256) {
        self.balances.write(to, self.balances.read(to) + amount);
    }
    #[external(v0)]
    fn balanceOf(self: @ContractState, account: ContractAddress) -> u256 {
        self.balances.read(account)
    }
    #[external(v0)]
    fn allowance(self: @ContractState, owner: ContractAddress, spender: ContractAddress) -> u256 {
        self.allowances.read((owner, spender))
    }
    #[external(v0)]
    fn transfer(ref self: ContractState, recipient: ContractAddress, amount: u256) -> bool {
        let from = get_caller_address();
        let b = self.balances.read(from);
        assert(b >= amount, 'CAMEL: insufficient balance');
        self.balances.write(from, b - amount);
        self.balances.write(recipient, self.balances.read(recipient) + amount);
        true
    }
    #[external(v0)]
    fn transferFrom(ref self: ContractState, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool {
        let spender = get_caller_address();
        let a = self.allowances.read((sender, spender));
        assert(a >= amount, 'CAMEL: insufficient allowance');
        self.allowances.write((sender, spender), a - amount);
        let b = self.balances.read(sender);
        assert(b >= amount, 'CAMEL: insufficient balance');
        self.balances.write(sender, b - amount);
        self.balances.write(recipient, self.balances.read(recipient) + amount);
        true
    }
    #[external(v0)]
    fn approve(ref self: ContractState, spender: ContractAddress, amount: u256) -> bool {
        self.allowances.write((get_caller_address(), spender), amount);
        true
    }
}

/// A JediSwap-v1-shaped pair the attacker controls. It reports whatever reserves it was built
/// with and, when the router calls `swap`, does `mode`:
///   0 = nothing (the claimed output never arrives)
///   1 = Core.withdraw(loot, attacker, 1)       (steal the router's Ekubo credit)
///   2 = Core.pay(loot)                          (settle on the router's behalf)
///   3 = router.swap(...)                        (re-enter the router)
///   4 = router.locked(0, [])                    (spoof Core's callback)
///   5 = Core.forward(attacker, [])             (hijack the router's lock)
#[starknet::contract]
pub mod EvilPair {
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress};
    use crate::ekubo::{IEkuboCoreDispatcher, IEkuboCoreDispatcherTrait, ILockerDispatcher, ILockerDispatcherTrait};
    use crate::router::{IStarkPadRouterDispatcher, IStarkPadRouterDispatcherTrait};

    #[storage]
    struct Storage {
        token0: ContractAddress,
        r0: u256,
        r1: u256,
        mode: u8,
        router: ContractAddress,
        core: ContractAddress,
        loot: ContractAddress,
        attacker: ContractAddress,
    }

    #[starknet::interface]
    trait IForward<T> {
        fn forward(ref self: T, to: ContractAddress, data: Span<felt252>) -> Span<felt252>;
    }

    #[constructor]
    fn constructor(
        ref self: ContractState, token0: ContractAddress, r0: u256, r1: u256, mode: u8, router: ContractAddress,
        core: ContractAddress, loot: ContractAddress, attacker: ContractAddress,
    ) {
        self.token0.write(token0);
        self.r0.write(r0);
        self.r1.write(r1);
        self.mode.write(mode);
        self.router.write(router);
        self.core.write(core);
        self.loot.write(loot);
        self.attacker.write(attacker);
    }

    #[external(v0)]
    fn token0(self: @ContractState) -> ContractAddress {
        self.token0.read()
    }
    #[external(v0)]
    fn token1(self: @ContractState) -> ContractAddress {
        self.loot.read()
    }
    #[external(v0)]
    fn get_reserves(self: @ContractState) -> (u256, u256, felt252) {
        (self.r0.read(), self.r1.read(), 0)
    }
    #[external(v0)]
    fn swap(ref self: ContractState, amount0Out: u256, amount1Out: u256, to: ContractAddress, data: Array<felt252>) {
        let mode = self.mode.read();
        let core = IEkuboCoreDispatcher { contract_address: self.core.read() };
        if mode == 1 {
            core.withdraw(self.loot.read(), self.attacker.read(), 1);
        } else if mode == 2 {
            core.pay(self.loot.read());
        } else if mode == 3 {
            IStarkPadRouterDispatcher { contract_address: self.router.read() }
                .swap(self.loot.read(), 1, self.attacker.read(), 0, self.attacker.read(), 9_999_999_999, array![].span());
        } else if mode == 4 {
            ILockerDispatcher { contract_address: self.router.read() }.locked(0, array![].span());
        } else if mode == 5 {
            IForwardDispatcher { contract_address: self.core.read() }.forward(self.attacker.read(), array![].span());
        }
    }
}
