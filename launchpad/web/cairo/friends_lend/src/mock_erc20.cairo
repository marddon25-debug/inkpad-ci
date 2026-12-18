// A small ERC20 for tests only. `tax_bps` > 0 burns that share of every transfer, to test taxed tokens.
#[starknet::contract]
pub mod MockErc20 {
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_caller_address};

    #[storage]
    struct Storage {
        decimals: u8,
        tax_bps: u256,
        bal: Map<ContractAddress, u256>,
        allow: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[constructor]
    fn constructor(ref self: ContractState, decimals: u8, tax_bps: u256, supply: u256, recipient: ContractAddress) {
        self.decimals.write(decimals);
        self.tax_bps.write(tax_bps);
        self.bal.write(recipient, supply);
    }

    #[starknet::interface]
    pub trait IMock<T> {
        fn balance_of(self: @T, account: ContractAddress) -> u256;
        fn decimals(self: @T) -> u8;
        fn approve(ref self: T, spender: ContractAddress, amount: u256) -> bool;
        fn transfer(ref self: T, recipient: ContractAddress, amount: u256) -> bool;
        fn transfer_from(ref self: T, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool;
    }

    #[abi(embed_v0)]
    impl MockImpl of IMock<ContractState> {
        fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
            self.bal.read(account)
        }
        fn decimals(self: @ContractState) -> u8 {
            self.decimals.read()
        }
        fn approve(ref self: ContractState, spender: ContractAddress, amount: u256) -> bool {
            self.allow.write((get_caller_address(), spender), amount);
            true
        }
        fn transfer(ref self: ContractState, recipient: ContractAddress, amount: u256) -> bool {
            move(ref self, get_caller_address(), recipient, amount);
            true
        }
        fn transfer_from(ref self: ContractState, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool {
            let me = get_caller_address();
            let a = self.allow.read((sender, me));
            assert(a >= amount, 'ERC20: allowance');
            self.allow.write((sender, me), a - amount);
            move(ref self, sender, recipient, amount);
            true
        }
    }

    fn move(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256) {
        let b = self.bal.read(from);
        assert(b >= amount, 'ERC20: balance');
        self.bal.write(from, b - amount);
        let tax = amount * self.tax_bps.read() / 10_000;
        self.bal.write(to, self.bal.read(to) + amount - tax);
    }
}
