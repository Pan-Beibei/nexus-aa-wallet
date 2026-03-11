import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export const SimpleAccountProxyModule = buildModule(
  "SimpleAccountProxyModule",
  (m) => {
    const implementation = m.getParameter("implementation");
    const calldata = m.getParameter("calldata");

    const simpleAccountProxy = m.contract("SimpleAccountProxy", [
      implementation,
      calldata,
    ]);
    return { simpleAccountProxy };
  },
);
