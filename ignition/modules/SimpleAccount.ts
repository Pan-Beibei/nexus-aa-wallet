import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export const SimpleAccountModule = buildModule("SimpleAccountModule", (m) => {
  const entryPointAddr = m.getParameter("entryPointAddr");

  const simpleAccount = m.contract("SimpleAccount", [entryPointAddr]);
  return { simpleAccount };
});
