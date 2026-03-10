// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// 提供确定性地址计算工具，部署前可预测合约地址
import "@openzeppelin/contracts/utils/Create2.sol";
// 	UUPS 代理合约标准实现，用于包装账户实现合约
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

// 	EntryPoint 的子合约接口，负责创建账户
import "@account-abstraction/contracts/interfaces/ISenderCreator.sol";
import "./SimpleAccount.sol";

/**
 * A sample factory contract for SimpleAccount
 * A UserOperations "initCode" holds the address of the factory, and a method call (to createAccount, in this sample factory).
 * The factory's createAccount returns the target account address even if it is already installed.
 * This way, the entryPoint.getSenderAddress() can be called either before or after the account is created.
 */
contract SimpleAccountFactory {
    /* 
        类型：SimpleAccount，public immutable
        作用：存储账户逻辑合约（实现合约）的地址
        所有通过工厂创建的账户都共享这一个实现合约
        immutable 保证部署后不可修改，节省 Gas 
    */
    SimpleAccount public immutable accountImplementation;

    /*
        类型：ISenderCreator，public immutable
        作用：存储 EntryPoint 内部的 SenderCreator 子合约地址
        用于权限校验：只有 SenderCreator 才能调用 createAccount()
     */
    ISenderCreator public immutable senderCreator;

    /*
        当非法调用者调用 createAccount() 时抛出
        包含三个参数便于调试：调用者地址、工厂地址、合法的 senderCreator 地址
    */
    error NotSenderCreator(address msgSender, address entity, address senderCreator);

    constructor(IEntryPoint _entryPoint) {
        accountImplementation = new SimpleAccount(_entryPoint);
        senderCreator = _entryPoint.senderCreator();
    }

    /**
     * create an account, and return its address.
     * returns the address even if the account is already deployed.
     * Note that during UserOperation execution, this method is called only if the account is not deployed.
     * This method returns an existing account address so that entryPoint.getSenderAddress() would work even after account creation
     */
    function createAccount(address owner, uint256 salt) public returns (SimpleAccount ret) {
        // 1. 权限校验
        // 只有 EntryPoint.SenderCreator 合约可以调用此方法,防止任意外部地址恶意创建账户
        require(msg.sender == address(senderCreator),
            NotSenderCreator(
                msg.sender,
                address(this),
                address(senderCreator)
            )
        );

        /*
            先用 getAddress() 预算出地址
            检查该地址是否已有代码（已部署）
            如果已部署 → 直接返回已有账户地址（不重复部署）
            如果未部署 → 继续创建
        */ 

        // 2. 预计算地址
        address addr = getAddress(owner, salt);

        // 3. 检查是否已部署
        uint256 codeSize = addr.code.length;
        if (codeSize > 0) {
            return SimpleAccount(payable(addr));
        }

        /*
            ERC1967Proxy 部署流程：
                │
                ├── 将 accountImplementation 地址写入代理存储槽
                └── delegatecall → SimpleAccount.initialize(owner)
                        └── 设置 owner，触发 SimpleAccountInitialized 事件
         */ 

        // 4. 部署新账户
        ret = SimpleAccount(payable(new ERC1967Proxy{salt : bytes32(salt)}(
                address(accountImplementation), // 指向实现合约
                abi.encodeCall(SimpleAccount.initialize, (owner)) // 初始化调用
            )));
    }

    /*
        Create2 地址计算公式:

        address = keccak256(
            0xff                    +   // 固定前缀
            factory_address         +   // 工厂地址
            salt                    +   // 用户提供的盐值
            keccak256(bytecode)         // 初始化代码的哈希
        )[12:]
    */ 

    /**
     * calculate the counterfactual address of this account as it would be returned by createAccount()
     */

    /*
        bytes32(salt) 对应 salt；
        keccak256(abi.encodePacked(type(ERC1967Proxy).creationCode, abi.encode(...))) 对应 init_code 的哈希；
        deployer 是工厂（address(this)），0xff 由 Create2 库内部添加。
    */ 

    function getAddress(address owner,uint256 salt) public virtual view returns (address) {
        return Create2.computeAddress(bytes32(salt), keccak256(abi.encodePacked(
                type(ERC1967Proxy).creationCode, // 代理合约的字节码
                abi.encode(
                    address(accountImplementation),
                    abi.encodeCall(SimpleAccount.initialize, (owner))
                )
            )));
    }
}


/*
    用户发起 UserOperation (含 initCode)
        │
        ▼
   EntryPoint
        │
        ├── SenderCreator.createSender(initCode)
        │           │
        │           ▼
        │   SimpleAccountFactory.createAccount(owner, salt)
        │           │
        │           ├── 权限校验（只允许 SenderCreator）
        │           ├── getAddress() 预算地址
        │           ├── 已存在？→ 直接返回
        │           └── 不存在？→ new ERC1967Proxy
        │                           └── delegatecall initialize(owner)
        │
        └── 继续执行 UserOperation...

*/ 

//如需继续深入讲解某一部分（如 Create2 原理、ERC1967 代理模式、或 SenderCreator 的作用），请告知！