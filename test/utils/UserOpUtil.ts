import { UserOperation } from "./UserOperation.js";
import {
  zeroAddress,
  keccak256,
  size,
  hexToNumber,
  slice,
  concat,
  toHex,
  padHex,
  parseAbiParameters,
  encodeAbiParameters,
} from "viem";
import type { Hex, Address } from "viem";

const DOMAIN_NAME = "ERC4337";
const DOMAIN_VERSION = "1";

/*
  是一个 8 字节哨兵标记，用来在 paymasterAndData 的末尾标识"这段数据后面附带了 paymaster 自己的签名"。
  在签名阶段，paymaster 的 signature 还不存在（还没签），但结构体里要编码 paymasterAndData。
  为了让链下哈希结果和链上验证对齐，需要一个机制：
    "如果存在 paymaster 签名，哈希时去掉它，但保留一个占位标记"

  PAYMASTER_SIG_MAGIC 就是这个占位标记。
*/
export const PAYMASTER_SIG_MAGIC = "0x22e325a297439656"; // keccak("PaymasterSignature")[:8]

/*
  这段代码是在计算 EIP-712 结构体类型哈希（typeHash），
  对应 PackedUserOperation 这个结构定义。
  这行代码是在生成 PackedUserOperation 的“结构指纹”，是签名可验证的基础。

    1. 把这段类型描述字符串转成字节数组（UTF-8 bytes）。
    2. 对这串字节做 Keccak-256 哈希，得到一个固定的 bytes32 值。

  为什么要这么做：
    在 EIP-712 中，签名消息不是直接签结构体，而是先算
    typeHash = keccak256("StructName(type1 field1,type2 field2,...)")
    这里的字符串必须和链上定义严格一致（字段顺序、类型、名字都不能变）
    你在 encodeUserOp 里把它作为第一个字段参与编码（test/utils/UserOp.ts:95 附近），
    这样链下签名和链上验证才能对上。
*/

// Matched to UserOperationLib.sol:
export const PACKED_USEROP_TYPEHASH = keccak256(
  Buffer.from(
    "PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)",
  ),
);

export const DefaultsForUserOp: UserOperation = {
  sender: zeroAddress,
  nonce: 0n,
  callData: "0x",
  callGasLimit: 0n,
  verificationGasLimit: 15_0_000n, // default verification gas. will add create2 cost (3200+200*length) if initCode exists
  preVerificationGas: 21_000n, // should also cover calldata cost.
  maxFeePerGas: 0n,
  maxPriorityFeePerGas: 1_000_000_000n,
  paymaster: zeroAddress,
  paymasterData: "0x",
  paymasterVerificationGasLimit: 3_00_000n,
  paymasterPostOpGasLimit: 0n,
  signature: "0x",
};

/*
  这个函数的作用是：
    从 paymasterAndData 末尾读取 paymaster 签名的字节长度，如果没有签名则返回 0。

    [paymaster 20B][verGasLimit 16B][postOpGasLimit 16B][paymasterData ...][sigLen 2B][sig sigLen B][MAGIC 8B]
                                                                              ↑                        ↑
                                                                        偏移 -10 到 -8           末尾 8 字节

  一句话总结： 通过检测末尾 8 字节是否为魔法标记，来判断是否附带了 paymaster 签名，
  有则读取其前 2 字节得到签名长度，没有则返回 0。
*/
export function getPaymasterSignatureLength(paymasterAndData: Hex): number {
  const paymasterDataLength = size(paymasterAndData); // 整个 paymasterAndData 的字节总长度
  const suffixLength = size(PAYMASTER_SIG_MAGIC); // MAGIC 的长度 = 8 字节
  // 数据至少要比 MAGIC 长，否则不可能有签名
  if (
    paymasterDataLength > suffixLength &&
    slice(
      paymasterAndData,
      paymasterDataLength - suffixLength, // 取末尾 8 字节
    ).toLowerCase() === PAYMASTER_SIG_MAGIC // 判断末尾是否是 MAGIC 标记
  ) {
    // 如果末尾确实是 PAYMASTER_SIG_MAGIC，说明有 paymaster 签名，接着读签名长度：
    // 即 MAGIC 占末尾 8 字节，sigLen 紧贴在 MAGIC 前面占 2 字节，所以从末尾数是 [-10, -8)。
    return hexToNumber(
      slice(
        paymasterAndData,
        paymasterDataLength - 10, // 从倒数第 10 字节开始
        paymasterDataLength - 8, // 到倒数第 8 字节结束（不含）
      ), // 这 2 字节 = sigLen
    );
  } else {
    return 0;
  }
}

/*
  这个函数的核心目标是：
    对 paymasterAndData 做 keccak256，
    但如果末尾有 paymaster 签名，要先把签名部分剥离，再计算哈希。

  签名的构造顺序是：
    先构造 paymasterAndData（此时 paymaster 签名还不存在）
    对整个 UserOp 计算哈希 → 用账户签名
    Paymaster 收到这个哈希后，再对其签名，把签名追加到 paymasterAndData 末尾
*/

export function keccakPaymasterAndData(paymasterAndData: Hex): Hex {
  const pmdLen = size(paymasterAndData); // 总字节长度
  // ↑ 检测末尾有没有 Paymaster 签名，有则返回签名字节数，没有返回 0
  const pmSigLength = getPaymasterSignatureLength(paymasterAndData);
  if (pmSigLength !== 0) {
    // 有 paymaster 签名的情况
    const dataToHash = slice(paymasterAndData, 0, pmdLen - pmSigLength - 10);
    // 截掉末尾的 [sigLen(2B) + sig(pmSigLength B) + MAGIC(8B)]
    // 共 pmSigLength + 10 字节
    // if there is a paymasterSignature, remove it before hashing, but still append the SIGNATURE_SUFFIX
    return keccak256(concat([dataToHash, PAYMASTER_SIG_MAGIC]));
    // 截掉签名后，末尾补上 MAGIC 再哈希
    // 这样哈希结果和"没有签名时直接加上 MAGIC 占位"的结果一致
  } else {
    // 没有 paymaster 签名，直接哈希
    return keccak256(paymasterAndData);
  }
}

// 两个 uint128 打包进一个 bytes32：[verificationGasLimit 16B | callGasLimit 16B]
export function packAccountGasLimits(
  verificationGasLimit: bigint,
  callGasLimit: bigint,
): Hex {
  return concat([
    padHex(toHex(verificationGasLimit), { size: 16 }), // 高 128 位
    padHex(toHex(callGasLimit), { size: 16 }), // 低 128 位
  ]);
}

export function packPaymasterData(
  paymaster: Address, // Paymaster 合约地址
  paymasterVerificationGasLimit: bigint, //Paymaster 验证阶段的 gas 上限
  postOpGasLimit: bigint, // Paymaster postOp 阶段的 gas 上限
  paymasterData: Hex | undefined, // Paymaster 自定义数据（如白名单策略参数）
  paymasterSignature: Hex | undefined, // 签名阶段：空或占位；提交阶段：实际签名 + sigLen + MAGIC
  forSigning: boolean,
): Hex {
  return concat([
    paymaster, // 20B
    padHex(toHex(paymasterVerificationGasLimit), { size: 16 }), // 16B
    padHex(toHex(postOpGasLimit), { size: 16 }), // 16B
    paymasterData ?? "0x", // 变长
    encodePaymasterSignature(paymasterSignature, forSigning), // 变长
  ]);
}

export function encodePaymasterSignature(
  pmSig: Hex | undefined,
  forSigning: boolean = false,
): Hex {
  if (pmSig == null) {
    // 没有 paymaster 参与
    return "0x";
  }
  if (forSigning) {
    // 签名还不存在，用占位标记保证哈希确定性
    return PAYMASTER_SIG_MAGIC;
  }
  // 完整编码：签名 + 签名长度（2B）+ MAGIC
  return concat([
    pmSig,
    padHex(toHex(size(pmSig)), { size: 2 }), // 2 字节大端序签名长度
    PAYMASTER_SIG_MAGIC, // 8 字节哨兵标记
  ]);
}

/*
  生成符合 EIP-712 规范的 Domain Separator，
  用于构造 UserOperation 的签名哈希，防止跨链、跨合约的签名重放攻击。
*/
export function getDomainSeparator(entryPoint: Address, chainId: bigint): Hex {
  const domainData = getErc4337TypedDataDomain(entryPoint, chainId);

  const domainTypeHash = keccak256(
    Buffer.from(
      "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
    ),
  );

  return keccak256(
    encodeAbiParameters(
      parseAbiParameters([
        "bytes32",
        "bytes32",
        "bytes32",
        "uint256",
        "address",
      ]),
      [
        domainTypeHash,
        keccak256(Buffer.from(domainData.name!)),
        keccak256(Buffer.from(domainData.version!)),
        domainData.chainId,
        domainData.verifyingContract,
      ],
    ),
  );
}

export function getErc4337TypedDataDomain(
  entryPoint: Address,
  chainId: bigint,
) {
  return {
    name: DOMAIN_NAME,
    version: DOMAIN_VERSION,
    chainId: chainId,
    verifyingContract: entryPoint,
  };
}

export function updateUserOpForEip7702Hash(
  op: UserOperation,
  delegate: Address,
): UserOperation {
  if (!(op.isEip7702 ?? false)) {
    throw new Error("initCode should start with INITCODE_EIP7702_MARKER");
  }
  return {
    ...op,
    factory: delegate,
  };
}
