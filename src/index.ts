#!/usr/bin/env bun
import { findCommand, parseCommandArgs, usageLine } from "./cli";
import { ConfigError, loadConfig } from "./config";

async function main(): Promise<void> {
  const [commandName = "help", ...args] = process.argv.slice(2);
  const command = findCommand(commandName);
  if (!command) {
    console.error(`error: unknown command "${commandName}"`);
    console.error(`usage: ${usageLine()}`);
    process.exit(1);
  }
  const { positionals, flags } = parseCommandArgs(commandName, args);
  await command.run(loadConfig(), positionals, flags);
}

try {
  await main();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
