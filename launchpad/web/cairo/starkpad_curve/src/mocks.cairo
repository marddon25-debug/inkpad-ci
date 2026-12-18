// Test-only contracts (never declared by scripts/starknet-pad-deploy.ts).

#[starknet::interface]
pub trait IMockMint<TState> {
    fn mint(ref self: TState, to: starknet::ContractAddress, amount: u256);
}

// 18-decimal ERC20 with an open mint: stands in for STRK in the non-fork unit tests.
#[starknet::contract]
pub mod MockQuote {
    use openzeppelin_token::erc20::{DefaultConfig, ERC20Component, ERC20HooksEmptyImpl};
    use starknet::ContractAddress;

    component!(path: ERC20Component, storage: erc20, event: ERC20Event);

    #[abi(embed_v0)]
    impl ERC20MixinImpl = ERC20Component::ERC20MixinImpl<ContractState>;
    impl ERC20InternalImpl = ERC20Component::InternalImpl<ContractState>;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
    }

    #[constructor]
    fn constructor(ref self: ContractState) {
        self.erc20.initializer("Mock Starknet Token", "mSTRK");
    }

    #[abi(embed_v0)]
    impl MintImpl of super::IMockMint<ContractState> {
        fn mint(ref self: ContractState, to: ContractAddress, amount: u256) {
            self.erc20.mint(to, amount);
        }
    }
}

#[starknet::interface]
pub trait IMockCoreView<TState> {
    fn registered(self: @TState, extension: starknet::ContractAddress) -> bool;
}

// Just enough of Ekubo Core for the pad's constructor (set_call_points). Unit tests never reach
// migration; graduation is proven against the REAL Ekubo on a mainnet fork (tests/test_fork.cairo).
#[starknet::contract]
pub mod MockEkuboCore {
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess};
    use starknet::{ContractAddress, get_caller_address};
    use crate::ekubo::CallPoints;

    #[storage]
    struct Storage {
        registered: Map<ContractAddress, bool>,
    }

    #[starknet::interface]
    trait ISetCallPoints<TState> {
        fn set_call_points(ref self: TState, call_points: CallPoints);
    }

    #[abi(embed_v0)]
    impl SetImpl of ISetCallPoints<ContractState> {
        fn set_call_points(ref self: ContractState, call_points: CallPoints) {
            assert(call_points.before_initialize_pool, 'EXPECTED_BEFORE_INIT');
            assert(!call_points.before_swap && !call_points.after_swap, 'NO_SWAP_HOOKS');
            self.registered.write(get_caller_address(), true);
        }
    }

    #[abi(embed_v0)]
    impl ViewImpl of super::IMockCoreView<ContractState> {
        fn registered(self: @ContractState, extension: ContractAddress) -> bool {
            self.registered.read(extension)
        }
    }
}
