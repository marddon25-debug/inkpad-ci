// StarkPadCurveToken: the token every STARKPad bonding-curve launch creates.
//
// A plain OpenZeppelin ERC20 (v3.0.0 component) with:
//   - a FIXED supply minted once, in the constructor, to the pad;
//   - 6 decimals and 1,000,000,000 supply, like a pump.fun mint;
//   - NO owner, NO mint function, NO pause, NO blacklist, NO transfer tax, NO upgrade;
//   - `burn` lets any holder destroy their own tokens (the pad uses it for migration dust).
// `pad()` and `creator()` are informational: they let indexers recognise pad tokens.

#[starknet::interface]
pub trait IStarkPadCurveToken<TState> {
    fn burn(ref self: TState, amount: u256);
    fn pad(self: @TState) -> starknet::ContractAddress;
    fn creator(self: @TState) -> starknet::ContractAddress;
    fn metadata_uri(self: @TState) -> ByteArray;
}

#[starknet::contract]
pub mod StarkPadCurveToken {
    use openzeppelin_token::erc20::{ERC20Component, ERC20HooksEmptyImpl};
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_caller_address};

    component!(path: ERC20Component, storage: erc20, event: ERC20Event);

    #[abi(embed_v0)]
    impl ERC20MixinImpl = ERC20Component::ERC20MixinImpl<ContractState>;
    impl ERC20InternalImpl = ERC20Component::InternalImpl<ContractState>;

    pub impl SixDecimals of ERC20Component::ImmutableConfig {
        const DECIMALS: u8 = 6;
    }

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
        pad: ContractAddress,
        creator: ContractAddress,
        metadata_uri: ByteArray,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        name: ByteArray,
        symbol: ByteArray,
        metadata_uri: ByteArray,
        supply: u256,
        recipient: ContractAddress,
        creator: ContractAddress,
    ) {
        self.erc20.initializer(name, symbol);
        self.erc20.mint(recipient, supply);
        self.pad.write(recipient);
        self.creator.write(creator);
        self.metadata_uri.write(metadata_uri);
    }

    #[abi(embed_v0)]
    impl PadTokenImpl of super::IStarkPadCurveToken<ContractState> {
        fn burn(ref self: ContractState, amount: u256) {
            self.erc20.burn(get_caller_address(), amount);
        }
        fn pad(self: @ContractState) -> ContractAddress {
            self.pad.read()
        }
        fn creator(self: @ContractState) -> ContractAddress {
            self.creator.read()
        }
        fn metadata_uri(self: @ContractState) -> ByteArray {
            self.metadata_uri.read()
        }
    }
}
