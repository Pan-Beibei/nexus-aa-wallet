import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export const TestUtilModule = buildModule("TestUtilModule", (m) => {
  const testUtil = m.contract("TestUtil", []);
  return { testUtil };
});
