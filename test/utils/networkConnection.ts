import hre from "hardhat";

export const connectionPromise = hre.network.connect();
