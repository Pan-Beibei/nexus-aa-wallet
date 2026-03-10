import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export const SimpleAccountFactoryModule = buildModule(
  "SimpleAccountFactoryModule",
  (m) => {
    const entryPointAddr = m.getParameter("entryPointAddr");

    const simpleAccountFactory = m.contract("SimpleAccountFactory", [
      entryPointAddr,
    ]);
    return { simpleAccountFactory };
  },
);
