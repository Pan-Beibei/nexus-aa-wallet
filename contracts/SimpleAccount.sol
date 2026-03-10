// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// 禁用三类代码风格警告，因为 AA 合约底层实现必须用到这些特性。
/* solhint-disable avoid-low-level-calls */
/* solhint-disable no-inline-assembly */
/* solhint-disable reason-string */

// 提供 椭圆曲线数字签名算法 (ECDSA) 工具函数
// 核心方法：ECDSA.recover(hash, signature) —— 从签名中恢复签名者地址
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

// 提供消息哈希处理工具
// 核心方法：toEthSignedMessageHash() —— 将哈希包装为以太坊标准签名格式
// 防止签名被跨协议重放攻击利用
import "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

// 为可升级合约提供初始化机制，替代构造函数
// 提供 initializer 修饰符，确保 initialize() 只能被调用一次
// 提供 _disableInitializers() —— 在构造函数中调用，防止实现合约被直接初始化：
import "@openzeppelin/contracts/proxy/utils/Initializable.sol";

// 实现 UUPS（Universal Upgradeable Proxy Standard） 升级模式
// 升级逻辑存放在实现合约中（而非代理合约），更节省 Gas
// 必须实现 _authorizeUpgrade() 来控制升级权限
import "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";

// 官方的账户抽象（Account Abstraction）实现，提供 BaseAccount 基类
import "@account-abstraction/contracts/core/BaseAccount.sol";

// 提供 SIG_VALIDATION_FAILED 等常量工具
import "@account-abstraction/contracts/core/Helpers.sol";

// 使合约能接收 ERC721/ERC1155 Token
import "@account-abstraction/contracts/accounts/callback/TokenCallbackHandler.sol";

/**
  * minimal account.
  *  this is sample minimal account.
  *  has execute, eth handling methods
  *  has a single signer that can send requests through the entryPoint.
  */
contract SimpleAccount is BaseAccount, TokenCallbackHandler, UUPSUpgradeable, Initializable {
    // 账户拥有者地址，public 表示自动生成 getter 函数，可被外部读取
    address public owner;

    // ERC-4337 的入口合约地址，private 只能在本合约内访问，immutable 构造时赋值后不可修改
    IEntryPoint private immutable _entryPoint;

    // 合约初始化时触发，记录 entryPoint 和 owner 地址。
    // indexed 关键字表示该字段会被索引，可以通过该字段过滤链上日志，方便前端或后端监听事件。
    event SimpleAccountInitialized(IEntryPoint indexed entryPoint, address indexed owner);

    // onlyOwner 修饰符用于限制函数只能由 owner 调用。
    // 将具体校验逻辑抽取到 _onlyOwner() 函数中，而不是直接写在修饰符里。
    // _; 表示继续执行被修饰的函数体。
    modifier onlyOwner() {
        _onlyOwner();
        _;
    }

    // 调用者既不是 owner 也不是合约自身
    // 调用者、合约地址、owner地址 (自定义错误)
    error NotOwner(address msgSender, address entity, address owner );

    // 调用者既不是 EntryPoint 也不是 owner
    // 调用者、合约地址、EntryPoint地址、owner地址 (自定义错误)
    error NotOwnerOrEntryPoint(address msgSender, address entity, address entryPoint, address owner);

    // @inheritdoc BaseAccount 表示继承 BaseAccount 中的注释文档。
    // override 表示重写了 BaseAccount 中的抽象函数。
    // virtual 表示允许子类继续重写此函数。
    // 作用：对外暴露 _entryPoint 的读取接口（因为 _entryPoint 本身是 private 的）。
    /// @inheritdoc BaseAccount
    function entryPoint() public view virtual override returns (IEntryPoint) {
        return _entryPoint;
    }

    // 这是一个特殊函数，当合约直接收到 ETH 转账时自动触发。
    // 函数体为空，表示直接接收 ETH，不做任何处理。
    // solhint-disable-next-line no-empty-blocks
    receive() external payable {}

    // 构造函数 
    constructor(IEntryPoint anEntryPoint) {
        _entryPoint = anEntryPoint;
        _disableInitializers();
    }

    // 权限校验函数 
    function _onlyOwner() internal view {
        // Directly from EOA owner, or through the account itself (which gets redirected through execute())
        require(
            msg.sender == owner || msg.sender == address(this),
            NotOwner(
                msg.sender,
                address(this),
                owner
            )
        );
    }

    /**
     * @dev The _entryPoint member is immutable, to reduce gas consumption.  To upgrade EntryPoint,
     * a new implementation of SimpleAccount must be deployed with the new EntryPoint address, then upgrading
      * the implementation by calling `upgradeTo()`
      * @param anOwner the owner (signer) of this account
     */
    function initialize(address anOwner) public virtual initializer {
        _initialize(anOwner);
    }

    function _initialize(address anOwner) internal virtual {
        owner = anOwner;
        emit SimpleAccountInitialized(entryPoint(), owner);
    }

    // Require the function call went through EntryPoint or owner
    function _requireForExecute() internal view override virtual {
        require(msg.sender == address(entryPoint()) || msg.sender == owner,
            NotOwnerOrEntryPoint(
                msg.sender,
                address(this),
                address(entryPoint()),
                owner
            )
        );
    }

    /// implement template method of BaseAccount
    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
    internal override virtual returns (uint256 validationData) {

        // UserOpHash can be generated using eth_signTypedData_v4
        if (owner != ECDSA.recover(userOpHash, userOp.signature))
            return SIG_VALIDATION_FAILED;
        return SIG_VALIDATION_SUCCESS;
    }

    /**
     * check current account deposit in the entryPoint
     */
    // 查询当前账户在 EntryPoint 中的押金余额。
    // ERC-4337 中账户需要在 EntryPoint 预存 ETH 用于支付 gas 费用。
    function getDeposit() public virtual view returns (uint256) {
        return entryPoint().balanceOf(address(this));
    }

    /**
     * deposit more funds for this account in the entryPoint
     */
    // payable 表示函数可以接收 ETH。
    // {value: msg.value} 表示将收到的 ETH 全部转发给 EntryPoint。
    function addDeposit() public payable {
        entryPoint().depositTo{value: msg.value}(address(this));
    }

    /**
     * withdraw value from the account's deposit
     * @param withdrawAddress target to send to
     * @param amount to withdraw
     */
    function withdrawDepositTo(address payable withdrawAddress, uint256 amount) public virtual onlyOwner {
        entryPoint().withdrawTo(withdrawAddress, amount);
    }

    // override 重写了 UUPSUpgradeable 中的抽象函数，必须实现，否则合约无法编译。
    // (newImplementation) 是一个空语句，作用是消除"未使用变量"的编译警告。
    // 调用 _onlyOwner() 确保只有 owner 才能升级合约。
    function _authorizeUpgrade(address newImplementation) internal view override {
        (newImplementation);
        _onlyOwner();
    }
}

