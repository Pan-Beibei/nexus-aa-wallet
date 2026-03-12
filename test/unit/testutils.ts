import {
  keccak256,
  toBytes,
  toHex,
  GetContractReturnType,
  createWalletClient,
  http,
  Address,
  parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { connectionPromise } from "../utils/networkConnection.js";

export const ONE_ETH = parseEther("1");
export const TWO_ETH = parseEther("2");
export const FIVE_ETH = parseEther("5");

/**
 * 定义在模块作用域的持久化计数器
  每次调用 createAccountOwner 都会递增
  保证多次调用生成不同但确定性的私钥
 */
let counter = 0;

// create non-random account, so gas calculations are deterministic
export function createAccountOwner() {
  // ++counter → toHex → toBytes → keccak256 生成私钥
  const counterHex = toHex(++counter);
  const privateKey = keccak256(toBytes(counterHex)) as `0x${string}`;

  // 用私钥创建 viem account
  const account = privateKeyToAccount(privateKey);

  // 创建 walletClient（可签名/发送交易）
  const walletClient = createWalletClient({
    account,
    chain: hardhat,
    transport: http(),
  });

  return {
    account, // 包含 address、signMessage 等
    walletClient, // 可发送交易
    privateKey, // 原始私钥（如需直接使用）
  };
}

// Deploys an implementation and a proxy pointing to this implementation
export async function createAccount(
  accountOwner: Address,
  _factoryAddr: Address,
) {
  const { networkHelpers, ignition, viem } = await connectionPromise;

  const simpleAccountFactory = await viem.getContractAt(
    "SimpleAccountFactory",
    _factoryAddr,
  );

  // 获取实现合约地址
  const implementation =
    await simpleAccountFactory.read.accountImplementation();

  // 获取 senderCreator 地址
  const senderCreator = await simpleAccountFactory.read.senderCreator();

  /*
    这是 Hardhat 本地节点提供的一个作弊指令，
    底层实际上是向节点发送一个特殊 RPC 调用：eth_hardhat_impersonateAccount

    它的效果是：告诉本地节点，允许任何人伪造以 senderCreator 地址作为 from 的交易，
    不需要提供对应的私钥签名。

    节点不再验证该地址发出的交易的签名，直接当作合法交易执行。
  */
  await networkHelpers.impersonateAccount(senderCreator);

  // 给 senderCreator 地址设置资金，确保后续交易有足够的余额
  await networkHelpers.setBalance(senderCreator, parseEther("1"));

  // 获取 senderCreator 对应的 WalletClient（依赖节点冒充签名）
  /*
    这行创建了一个以 senderCreator 地址为身份的 WalletClient。

    正常的 WalletClient 需要绑定一个有私钥的账户（EOA）才能签名。
    但因为上一行已经开启了冒充，Hardhat 节点会跳过签名验证，
    直接接受任何声称 from = senderCreator 的交易。
  */
  const senderCreatorWalletClient = await viem.getWalletClient(senderCreator);

  // 先预算地址（纯计算，不发交易）
  const accountAddress = await simpleAccountFactory.read.getAddress([
    accountOwner,
    0n,
  ]);

  // 使用 senderCreatorWalletClient 调用工厂合约的 createAccount 方法，部署账户合约

  /*
    地址（Address）只是一个字符串,
    account 是 viem 的一个对象，包含地址以及与该地址交互所需的能力.

    viem 的 write 调用时，光知道"从哪个地址发"还不够，
    它还需要知道用什么方式签名这笔交易。

    .account 对象里的 type 字段告诉 viem 签名策略：

    type	含义:
      "local"	本地用私钥签名（privateKeyToAccount 创建的）
      "json-rpc"	委托节点签名（getWalletClient 获取的冒充账户）

    senderCreatorWalletClient.account 的 type 是 "json-rpc"，
    意思是：把签名请求发给 Hardhat 节点，节点因为 impersonateAccount 直接放行，
    不真正验签。
 */
  await simpleAccountFactory.write.createAccount([accountOwner, 0n], {
    account: senderCreatorWalletClient.account,
  });

  // 获取 SimpleAccount 合约实例
  const proxy = await viem.getContractAt("SimpleAccount", accountAddress);

  return {
    implementation,
    simpleAccountFactory,
    proxy,
  };
}

export async function isDeployed(addr: Address): Promise<boolean> {
  const { viem } = await connectionPromise;
  const publicClient = await viem.getPublicClient();
  const code = await publicClient.getCode({ address: addr });
  return code !== undefined && code !== "0x";
}
