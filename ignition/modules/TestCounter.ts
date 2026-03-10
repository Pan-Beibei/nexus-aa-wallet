import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export const TestCounterModule = buildModule("TestCounterModule", (m) => {
  const testCounter = m.contract("TestCounter", []);
  return { testCounter };
});
