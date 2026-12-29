// Usage: npx tsx scripts/record-fixture.ts <name> [versions...]
// Fetches the live packument, keeps only the fields Safehop reads, and records OSV answers.
import { recordPackage } from "./fixture-lib.js";

const [name, ...wanted] = process.argv.slice(2);
if (!name) throw new Error("usage: record-fixture <name> [versions...]");
const kept = await recordPackage(name, wanted);
console.log(`recorded ${name}: ${kept.join(", ")}`);
