// Read-only operator diagnostic. Does not delete, expire, release, kill or
// restart anything. Keep the output local when it contains process IDs.
import { DEFAULT_RAM_CONSUMERS_PATH, inspectMemoryReservations } from '../src/autoapply/shared-memory-budget.js';
const report=inspectMemoryReservations(DEFAULT_RAM_CONSUMERS_PATH);
console.log(JSON.stringify(report,null,2));
if(report.state==='unavailable')process.exitCode=2;
else if(report.reservations.length)process.exitCode=75;
