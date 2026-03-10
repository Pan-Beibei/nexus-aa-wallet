// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.28;

import "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import "@account-abstraction/contracts/core/Eip7702Support.sol";

/**
    TestUtil 是一个典型的测试辅助合约，它的核心价值是将 internal/library 级别的函数包装为 external，
    使得链下测试框架（如 Hardhat/Foundry）可以直接调用并验证这些底层逻辑。
 */

contract TestUtil {
    // 将 UserOperationLib 库的方法绑定到 PackedUserOperation 类型上，使其可以用 .encode() 等方式调用。
    using UserOperationLib for PackedUserOperation;

    /**
        作用：将 PackedUserOperation 结构体编码为 bytes
        calldata：参数从调用数据读取，节省 gas
        pure：不读写链上状态
        op.encode(0)：调用库函数进行 ABI 编码，参数 0 通常表示某种编码标志位
     */
    function encodeUserOp(PackedUserOperation calldata op) external pure returns (bytes memory){
        return op.encode(0);
    }

    /**
     * 
        作用：判断传入的 initCode 是否符合 EIP-7702 的 initCode 格式
        EIP-7702 是以太坊关于账户委托的提案，允许 EOA 临时设置代码
        该函数将内部的 _isEip7702InitCode 暴露为 external，方便测试脚本调用
     * 
     */
    function isEip7702InitCode(bytes calldata initCode) external pure returns (bool) {
        return Eip7702Support._isEip7702InitCode(initCode);
    }
}
