import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export const MockEntryPointModule = buildModule("MockEntryPointModule", (m) => {
  const mockEntryPoint = m.contract("MockEntryPoint", []);
  return { mockEntryPoint };
});
