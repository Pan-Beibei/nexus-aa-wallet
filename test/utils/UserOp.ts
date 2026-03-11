import { PackedUserOperation, UserOperation } from "./UserOperation.js";
import {
  zeroAddress,
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  size,
  slice,
  hexToNumber,
  concat,
  padHex,
  hexToBytes,
  serializeSignature,
} from "viem";
import type { Hex, Address, Account } from "viem";
import { sign } from "viem/accounts";
import {
  PAYMASTER_SIG_MAGIC,
  PACKED_USEROP_TYPEHASH,
  DefaultsForUserOp,
  getPaymasterSignatureLength,
  keccakPaymasterAndData,
  packAccountGasLimits,
  packPaymasterData,
  getDomainSeparator,
  updateUserOpForEip7702Hash,
} from "./UserOpUtil.js";

export const EMPTY_HEX: Hex = "0x";
export const INITCODE_EIP7702_MARKER: Hex = "0x7702";
const EIP712 = "0x1901"; // EIP-712 固定魔术前缀，区分结构化数据与普通消息

export function fillUserOpDefaults(
  op: Partial<UserOperation>,
  defaults = DefaultsForUserOp,
): UserOperation {
  const partial: any = { ...op };
  // we want "item:undefined" to be used from defaults, and not override defaults, so we must explicitly
  // remove those so "merge" will succeed.
  for (const key in partial) {
    if (partial[key] == null) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete partial[key];
    }
  }
  const filled = { ...defaults, ...partial };
  return filled;
}

/*
  把 PackedUserOperation ABI编码成 bytes，用于后续 keccak256 哈希（签名）或 gas 估算。

  encodeUserOp 本身不做哈希，只负责编码；调用方再对其结果 keccak256 得到 structHash。
  这与 ERC-4337 规范中 getUserOpHash() 的链上实现严格对应。
*/
export function encodeUserOp(userOp: UserOperation, forSignature = true): Hex {
  const packedUserOp = packUserOp(userOp);
  // forSignature = true（默认，用于签名）
  if (forSignature) {
    // encodeAbiParameters 拿到这份清单后，按照 ABI 规范把对应的值逐一编码成二进制
    return encodeAbiParameters(
      parseAbiParameters([
        "bytes32",
        "address",
        "uint256",
        "bytes32",
        "bytes32",
        "bytes32",
        "uint256",
        "bytes32",
        "bytes32",
      ]),
      [
        PACKED_USEROP_TYPEHASH, // ← EIP-712 typeHash，结构指纹
        packedUserOp.sender,
        packedUserOp.nonce,
        keccak256(packedUserOp.initCode), // ← bytes → bytes32
        keccak256(packedUserOp.callData), // ← bytes → bytes32
        packedUserOp.accountGasLimits, // ← bytes32（已打包）
        packedUserOp.preVerificationGas,
        packedUserOp.gasFees, // ← bytes32（已打包）
        keccakPaymasterAndData(packedUserOp.paymasterAndData), //  ← bytes → bytes32（会剥除 pmSig）
      ],
    );
    /*
      所有 bytes 类型字段都被 keccak256 压缩成 bytes32，
      这是 EIP-712 对动态类型的强制规范。最终所有字段都是定长，
      结果是一段固定结构的 bytes，再经 keccak256 得到 structHash。
    */
  } else {
    // forSignature = false（用于 gas 估算）
    // 保留原始字节长度，用来精确模拟链上实际 calldata 大小，从而估算 gas。
    // for the purpose of calculating gas cost encode also signature (and no keccak of bytes)
    return encodeAbiParameters(
      parseAbiParameters([
        "bytes32",
        "address",
        "uint256",
        "bytes",
        "bytes",
        "bytes32",
        "uint256",
        "bytes32",
        "bytes",
        "bytes",
      ]),
      [
        PACKED_USEROP_TYPEHASH,
        packedUserOp.sender,
        packedUserOp.nonce,
        packedUserOp.initCode, // ← 原始 bytes，不哈希
        packedUserOp.callData, // ← 原始 bytes，不哈希
        packedUserOp.accountGasLimits,
        packedUserOp.preVerificationGas,
        packedUserOp.gasFees,
        packedUserOp.paymasterAndData, // ← 原始 bytes，不哈希
        packedUserOp.signature, // ← 额外包含签名
      ],
    );
  }
}

/*
  这个函数将"展开的" UserOperation 压缩打包成 ERC-4337 链上合约期望的 PackedUserOperation 格式。

  UserOperation 是链下工具友好的格式，字段分散清晰；
  而 PackedUserOperation 是链上 EntryPoint 合约读取的格式，
  为节省 calldata gas，把多个字段压缩进一个 bytes32 或拼进一个 bytes。
*/
export function packUserOp(
  userOp: UserOperation,
  forSigning: boolean = false,
): PackedUserOperation {
  // 两个 uint128 拼成一个 bytes32（高 128 位 | 低 128 位），链上合约用位移解包。
  const accountGasLimits = packAccountGasLimits(
    userOp.verificationGasLimit,
    userOp.callGasLimit,
  );
  const gasFees = packAccountGasLimits(
    userOp.maxPriorityFeePerGas,
    userOp.maxFeePerGas,
  );

  /*
    只有 paymaster 地址有效时才打包，内部布局：
      [paymaster 20B][verGasLimit 16B][postOpGasLimit 16B][paymasterData ...][pmSig编码]
  
    若 paymaster 缺失则为空 0x

    实际签名流程：
      UserOperation
          ↓ packUserOp()
      PackedUserOperation（字段压缩后的结构）
          ↓ encodeUserOp(op, forSignature=true)
      ABI编码结果（bytes）  ← 这里 bytes 类型字段已被 keccak256 替换
          ↓ keccak256(...)
      structHash（bytes32）← EIP-712 的结构体哈希
          ↓ EIP-712 包装：keccak256(0x1901 ++ domainSeparator ++ structHash)
      最终摘要（digest）
          ↓ ECDSA 签名
      signature
  */
  let paymasterAndData = EMPTY_HEX;
  if (
    userOp.paymaster != null &&
    userOp.paymaster?.length >= 20 &&
    userOp.paymaster !== zeroAddress
  ) {
    paymasterAndData = packPaymasterData(
      userOp.paymaster,
      userOp.paymasterVerificationGasLimit!,
      userOp.paymasterPostOpGasLimit!,
      userOp.paymasterData,
      userOp.paymasterSignature,
      forSigning,
    );
  }
  let initCode = EMPTY_HEX;
  if (userOp.factory != null) {
    // 普通 CREATE2 部署
    initCode = concat([userOp.factory, userOp.factoryData ?? EMPTY_HEX]);
  } else if (userOp.isEip7702 ?? false) {
    // EIP-7702 标记，无额外数据
    initCode = INITCODE_EIP7702_MARKER;

    // EIP-7702 + 附加数据
    if (userOp.factoryData != null && userOp.factoryData !== EMPTY_HEX) {
      // "0x7702" + "000...0" → 凑足 20 字节地址长度，作为伪造的"工厂地址"占位
      const initCodeMarker: Hex = padHex(INITCODE_EIP7702_MARKER, {
        size: 20, // 目标 20 字节（和一个地址等长）
        dir: "right", // 右填充，零在低位，标记在高位 —— 与原代码意图一致
      });
      initCode = concat([initCodeMarker, userOp.factoryData ?? EMPTY_HEX]);
    }
  }
  return {
    sender: userOp.sender,
    nonce: userOp.nonce,
    callData: userOp.callData,
    accountGasLimits,
    initCode,
    preVerificationGas: userOp.preVerificationGas,
    gasFees,
    paymasterAndData,
    signature: userOp.signature,
  };
}

/*
  计算一个 UserOperation 的唯一哈希值，用于账户所有者签名。
  链上 EntryPoint 合约会用相同算法重新计算该哈希，来验证签名的合法性。
*/
export function getUserOpHash(
  op: UserOperation,
  entryPoint: Address,
  chainId: bigint,
) {
  // 调用 encodeUserOp 将 UserOperation 按 EIP-712 结构体格式编码：
  const packed = encodeUserOp(op, true);
  //按 EIP-712 格式拼接最终哈希
  return keccak256(
    concat([
      EIP712, // EIP-712 固定魔术前缀，区分结构化数据与普通消息
      getDomainSeparator(entryPoint, chainId), // 	绑定到特定 chainId + entryPoint 地址，防止跨链/跨合约重放
      keccak256(packed), // UserOp 结构体本身的哈希（structHash）
    ]),
  );
}

export function getUserOpHashWithEip7702(
  op: UserOperation,
  entryPoint: Address,
  chainId: bigint,
  delegate: Address,
): Hex {
  const op1 = updateUserOpForEip7702Hash(op, delegate);
  return getUserOpHash(op1, entryPoint, chainId);
}

export async function signUserOp(
  op: UserOperation,
  privateKey: Hex,
  entryPoint: Address,
  chainId: bigint,
  eip7702delegate?: Address,
): Promise<UserOperation> {
  let message: Hex;
  if (op.isEip7702 ?? false) {
    if (eip7702delegate == null) {
      throw new Error("Must have eip7702delegate to sign");
    }
    message = getUserOpHashWithEip7702(
      op,
      entryPoint,
      chainId,
      eip7702delegate,
    );
  } else {
    message = getUserOpHash(op, entryPoint, chainId);
  }

  const sig = await sign({
    hash: message,
    privateKey,
  });
  // that's equivalent of:  await signer.signTypedData(domain, types, packUserOp(op));
  // (but without "async")
  const signedMessage1 = serializeSignature(sig);
  return {
    ...op,
    signature: signedMessage1,
  };
}
