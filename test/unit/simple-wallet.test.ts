import { describe, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, encodeFunctionData, parseAbiItem } from "viem";
import { connectionPromise } from "../utils/networkConnection.js";
import { setupFixtures } from "../fixtures/setup.fixture.js";
import {
  ONE_ETH,
  TWO_ETH,
  createAccount,
  createAccountOwner,
} from "./testutils.js";
import {
  fillUserOpDefaults,
  encodeUserOp,
  packUserOp,
  EMPTY_HEX,
} from "../utils/UserOp.js";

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

  describe("#validateUserOp", () => {});
});
