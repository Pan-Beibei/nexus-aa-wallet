import { connectionPromise } from "../utils/networkConnection.js";
import { SimpleAccountFactoryModule } from "../../ignition/modules/SimpleAccountFactory.js";
import { MockEntryPointModule } from "../../ignition/modules/MockEntryPoint.js";
import { TestUtilModule } from "../../ignition/modules/TestUtil.js";
import { TestCounterModule } from "../../ignition/modules/TestCounter.js";
import { SimpleAccountModule } from "../../ignition/modules/SimpleAccount.js";
import { SimpleAccountProxyModule } from "../../ignition/modules/SimpleAccountProxy.js";
import { encodeFunctionData } from "viem";

export async function setupFixtures() {
  const { viem, ignition } = await connectionPromise;

  const publicClient = await viem.getPublicClient();
  const [firstAccount, secondAccount, thirdAccount] =
    await viem.getWalletClients();

  // 部署 EntryPoint 合约
  const { mockEntryPoint } = await ignition.deploy(MockEntryPointModule);

  // constructor(IEntryPoint _entryPoint) 不是要你传“接口对象”，
  // 而是要传“一个合约地址”，这个地址在 Solidity 里会被当成 IEntryPoint 来调用。
  const { simpleAccountFactory } = await ignition.deploy(
    SimpleAccountFactoryModule,
    {
      parameters: {
        SimpleAccountFactoryModule: {
          entryPointAddr: mockEntryPoint.address,
        },
      },
    },
  );

  // 部署 TestUtil 合约
  const { testUtil } = await ignition.deploy(TestUtilModule);

  const { testCounter } = await ignition.deploy(TestCounterModule);

  const { simpleAccount } = await ignition.deploy(SimpleAccountModule, {
    parameters: {
      SimpleAccountModule: {
        entryPointAddr: thirdAccount.account.address, // 这里我们用第三个账户地址来模拟 EntryPoint 的调用权限
      },
    },
  });

  const initCalldata = encodeFunctionData({
    abi: simpleAccount.abi,
    functionName: "initialize",
    args: [firstAccount.account.address],
  });

  const { simpleAccountProxy } = await ignition.deploy(
    SimpleAccountProxyModule,
    {
      parameters: {
        SimpleAccountProxyModule: {
          implementation: simpleAccount.address, // 这里我们用第三个账户地址来模拟 EntryPoint 的调用权限
          calldata: initCalldata, // 使用初始化数据
        },
      },
    },
  );

  return {
    viem,
    publicClient,
    mockEntryPoint,
    simpleAccountFactory,
    testUtil,
    testCounter,
    simpleAccount,
    firstAccount,
    secondAccount,
    thirdAccount,
    simpleAccountProxy,
  };
}
