import { describe, beforeEach, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  getAddress,
  encodeFunctionData,
  parseAbiItem,
  Address,
  Hex,
  parseEther,
  zeroHash,
  zeroAddress,
} from "viem";
import { connectionPromise } from "../utils/networkConnection.js";
import { setupFixtures } from "../fixtures/setup.fixture.js";
import {
  ONE_ETH,
  TWO_ETH,
  createAccount,
  createAccountOwner,
  isDeployed,
} from "./testutils.js";
import {
  fillUserOpDefaults,
  encodeUserOp,
  packUserOp,
  EMPTY_HEX,
  signUserOp,
  getUserOpHash,
} from "../utils/UserOp.js";
import { UserOperation } from "../utils/UserOperation.js";

describe("SimpleAccount", function () {
  let shared: Awaited<ReturnType<typeof setupFixtures>>;
  let accountOwner: Awaited<ReturnType<typeof createAccountOwner>>;

  beforeEach(async () => {
    const { networkHelpers } = await connectionPromise;
    shared = await networkHelpers.loadFixture(setupFixtures);
    accountOwner = createAccountOwner();
  });

  /**
   * 这个测试验证的是：合约 owner 可以直接调用 execute 发起转账（而不必通过 EntryPoint 打包 UserOperation）。
   * 这对应了 SimpleAccount 的权限设计——owner 和 EntryPoint 都被允许调用 execute，如
   */
  it("owner should be able to call transfer", async () => {
    const { proxy: account } = await createAccount(
      shared.firstAccount.account.address,
      shared.simpleAccountFactory.address,
    );
    await shared.firstAccount.sendTransaction({
      to: account.address,
      value: TWO_ETH,
    });
    await account.write.execute([
      shared.secondAccount.account.address,
      ONE_ETH,
      "0x",
    ]);
  });

  it("other account should not be able to call transfer", async () => {
    const { proxy: account } = await createAccount(
      shared.firstAccount.account.address,
      shared.simpleAccountFactory.address,
    );

    // 用非 owner 的钱包绑定合约实例
    const accountAsOther = await shared.viem.getContractAt(
      "SimpleAccount",
      account.address,
      { client: { wallet: shared.secondAccount } },
    );

    const firstAddress = shared.firstAccount.account.address;
    const secondAddress = shared.secondAccount.account.address;
    const thirdAddress = shared.thirdAccount.account.address;
    const entryPointAddress = shared.mockEntryPoint.address;

    await shared.viem.assertions.revertWithCustomErrorWithArgs(
      accountAsOther.write.execute([thirdAddress, ONE_ETH, "0x"]),
      account,
      "NotOwnerOrEntryPoint",
      [
        getAddress(secondAddress),
        getAddress(account.address),
        getAddress(entryPointAddress),
        getAddress(firstAddress),
      ],
    );
  });

  it("should pack in js the same as solidity", async () => {
    const firstAddress = shared.firstAccount.account.address;
    const op = await fillUserOpDefaults({ sender: firstAddress });
    const encoded = encodeUserOp(op);
    const packed = packUserOp(op);
    assert.equal(encoded, await shared.testUtil.read.encodeUserOp([packed]));
  });

  describe("#executeBatch", () => {
    let account: Awaited<ReturnType<typeof createAccount>>["proxy"];

    beforeEach(async () => {
      ({ proxy: account } = await createAccount(
        shared.firstAccount.account.address,
        shared.simpleAccountFactory.address,
      ));
    });

    it("should allow transfer value", async () => {
      // 构造一笔调用 TestCounter.justemit() 的 calldata（交易输入数据），但不发送交易
      const counterJustEmit = encodeFunctionData({
        abi: shared.testCounter.abi,
        functionName: "justemit",
      });
      // 先给账户转点钱，确保有余额
      await shared.firstAccount.sendTransaction({
        to: account.address,
        value: TWO_ETH,
      });

      const { account: target } = createAccountOwner();

      const txHash = await account.write.executeBatch([
        [
          {
            target: target.address,
            value: TWO_ETH,
            data: EMPTY_HEX,
          },
          {
            target: shared.testCounter.address,
            value: 0n,
            data: counterJustEmit,
          },
        ],
      ]);

      // 1. 等待交易确认，拿到 receipt（含 blockHash）
      const rcpt = await shared.publicClient.waitForTransactionReceipt({
        hash: txHash,
      });

      // 2. 查询该区块内 TestCounter 发出的 CalledFrom 事件
      const targetLogs = await shared.publicClient.getLogs({
        address: shared.testCounter.address,
        event: parseAbiItem("event CalledFrom(address sender)"),
        blockHash: rcpt.blockHash,
      });

      assert.equal(
        await shared.publicClient.getBalance({ address: target.address }),
        TWO_ETH,
      );

      assert.equal(targetLogs.length, 1);
    });
  });

  describe("#validateUserOp", () => {
    let entryPointEoa: Address;
    let userOp: UserOperation;
    let userOpHash: Hex;
    let preBalance: bigint;
    let expectedPay: bigint;
    let account: any;

    const actualGasPrice = 1000_000_000n;

    beforeEach(async () => {
      entryPointEoa = shared.thirdAccount.account.address;
      const eoaWalletClient = await shared.viem.getWalletClient(entryPointEoa);

      account = await shared.viem.getContractAt(
        "SimpleAccount", // 用 SimpleAccount 的 ABI（而不是 Proxy 的）
        shared.simpleAccountProxy.address, // 绑定到 proxy 的地址
        { client: { wallet: eoaWalletClient } }, // epAsSigner = thirdAccount（模拟 EntryPoint）
      );

      // 先给账户转点钱，确保有余额
      await shared.firstAccount.sendTransaction({
        to: account.address,
        value: parseEther("0.2"),
      });

      const callGasLimit = 200_000n;
      const verificationGasLimit = 100_000n;
      const maxFeePerGas = 3_000_000_000n;
      const chainId = await shared.publicClient.getChainId();

      // 构造一个携带签名的 UserOperation， 其他字段不变
      userOp = await signUserOp(
        fillUserOpDefaults({
          sender: account.address,
          callGasLimit,
          verificationGasLimit,
          maxFeePerGas,
        }),
        accountOwner.privateKey,
        entryPointEoa,
        BigInt(chainId),
      );

      // 计算 UserOperation 的哈希（与链上 EntryPoint 计算方法一致）
      userOpHash = getUserOpHash(userOp, entryPointEoa, BigInt(chainId));

      /*
        expectedPay 是模拟 EntryPoint 向账户收取的 预付 gas 费用（prefund），
        即 validateUserOp 的第三个参数 missingAccountFunds。
      */
      expectedPay = actualGasPrice * (callGasLimit + verificationGasLimit);
      // 获取操作前的账户余额
      preBalance = await shared.publicClient.getBalance({
        address: account.address,
      });

      const packedOp = packUserOp(userOp);

      const ret = await account.write.validateUserOp([
        packedOp,
        userOpHash,
        expectedPay,
      ]);
    });

    // validateUserOp 执行后，账户确实向 EntryPoint 支付了预付 gas 费用（prefund）
    it("should pay", async () => {
      const postBalance = await shared.publicClient.getBalance({
        address: account.address,
      });
      // 这个断言是精确的， 因为这是主动转账，不是实际消耗
      // preBalance（调用前余额）- postBalance（调用后余额）= expectedPay（应付金额）
      assert.equal(preBalance - postBalance, expectedPay);
    });

    it("should return NO_SIG_VALIDATION on wrong signature", async () => {
      const packedOp = packUserOp(userOp);
      const { result } = await account.simulate.validateUserOp(
        [{ ...packedOp, nonce: 1n }, zeroHash, 0n],
        { account: entryPointEoa }, // ← 模拟 msg.sender = entryPointEoa
      );
      assert.equal(result, 1n);
    });
  });

  describe("#SimpleAccountFactory", () => {
    it("should reject calls coming from any address that is not SenderCreator", async () => {
      const { account: owner } = createAccountOwner();
      const deployer = shared.simpleAccountFactory;
      const senderCreator = await shared.mockEntryPoint.read.senderCreator();

      await shared.viem.assertions.revertWithCustomErrorWithArgs(
        deployer.write.createAccount([owner.address, 1234n]),
        deployer,
        "NotSenderCreator",
        [
          getAddress(shared.firstAccount.account.address),
          getAddress(deployer.address),
          getAddress(senderCreator),
        ],
      );

      const { networkHelpers } = await connectionPromise;
      await networkHelpers.setBalance(senderCreator, parseEther("1"));
      await networkHelpers.impersonateAccount(senderCreator);

      const senderCreatorWalletClient =
        await shared.viem.getWalletClient(senderCreator);

      // 静态调用（不发交易）来预算地址，验证 createAccount 的调用权限逻辑是否正确
      const { result: accountAddress } = await deployer.simulate.createAccount(
        [owner.address, 1234n],
        {
          account: senderCreator,
        },
      );
      // 地址还未部署，所以 isDeployed 应该返回 false
      assert.equal(await isDeployed(accountAddress), false);

      // 真正发交易来部署地址，验证 createAccount 的调用权限逻辑是否正确
      await deployer.write.createAccount([owner.address, 1234n], {
        account: senderCreatorWalletClient.account,
      });
      // 地址已经部署，所以 isDeployed 应该返回 true
      assert.equal(await isDeployed(accountAddress), true);
    });
  });
});
