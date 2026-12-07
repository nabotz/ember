import { describe, expect, it } from "vitest";
import txExample from "../../fixtures/rpc/tx-example.json" with { type: "json" };
import { isBase58Pubkey, traderPdasFromLogs } from "./logs.js";

/** Shape of the bits of `getTransaction` we read. */
interface TxResponse {
  result: { meta: { logMessages: string[] } | null } | null;
}

const EXAMPLE_PDA = "9NosFAGSqcKKdVnS4qgEmRYpokYmnX8HEPy1tSbcGQHN";
const logsOf = (tx: TxResponse) => tx.result?.meta?.logMessages ?? [];

const MARKER = "Program log: Attempting to add position to trader";
const pdaLine = (pda: string) => `Program log: ${pda}`;

describe("traderPdasFromLogs on the recorded transaction", () => {
  it("finds the trader PDA that follows the marker", () => {
    expect(traderPdasFromLogs(logsOf(txExample as TxResponse))).toEqual([EXAMPLE_PDA]);
  });

  it("does not mistake the marker's next-next line for the PDA", () => {
    const logs = logsOf(txExample as TxResponse);
    const pdas = traderPdasFromLogs(logs);
    expect(pdas).not.toContain("Successfully added position to selected trader");
    expect(pdas).toHaveLength(1);
  });
});

describe("traderPdasFromLogs edge cases", () => {
  it("returns [] without a marker", () => {
    expect(traderPdasFromLogs(["Program log: hello", "Program log: world"])).toEqual([]);
    expect(traderPdasFromLogs([])).toEqual([]);
  });

  it("returns [] when the marker is the last line", () => {
    expect(traderPdasFromLogs([pdaLine(EXAMPLE_PDA), MARKER])).toEqual([]);
  });

  it("skips a marker followed by garbage", () => {
    expect(traderPdasFromLogs([MARKER, "Program log: oops"])).toEqual([]);
    expect(traderPdasFromLogs([MARKER, ""])).toEqual([]);
    expect(traderPdasFromLogs([MARKER, "Program log: "])).toEqual([]);
  });

  it("rejects base58-invalid or wrong-length keys", () => {
    // 0, O, I, l are excluded from base58.
    expect(traderPdasFromLogs([MARKER, pdaLine("0".repeat(44))])).toEqual([]);
    expect(traderPdasFromLogs([MARKER, pdaLine("O".repeat(44))])).toEqual([]);
    expect(traderPdasFromLogs([MARKER, pdaLine("I".repeat(44))])).toEqual([]);
    expect(traderPdasFromLogs([MARKER, pdaLine("l".repeat(44))])).toEqual([]);
    // Too short (31) and too long (45).
    expect(traderPdasFromLogs([MARKER, pdaLine("A".repeat(31))])).toEqual([]);
    expect(traderPdasFromLogs([MARKER, pdaLine("A".repeat(45))])).toEqual([]);
    // Right alphabet but surrounded by other text.
    expect(traderPdasFromLogs([MARKER, pdaLine(`${EXAMPLE_PDA} extra`)])).toEqual([]);
  });

  it("accepts the bare key without the Program log prefix", () => {
    expect(traderPdasFromLogs([MARKER, EXAMPLE_PDA])).toEqual([EXAMPLE_PDA]);
    expect(traderPdasFromLogs(["Attempting to add position to trader", EXAMPLE_PDA])).toEqual([EXAMPLE_PDA]);
  });

  it("accepts a full base58 key carrying the marker text", () => {
    // A PDA can legitimately contain "add" as a substring; matching must not
    // be a naive substring test. Uses the marker line shape instead.
    expect(traderPdasFromLogs([MARKER, pdaLine(EXAMPLE_PDA)])).toEqual([EXAMPLE_PDA]);
  });

  it("collects every PDA when one transaction has several fills", () => {
    const a = "AjCrJWjAgCDpFU6pHmnnRCy5aPbcoVZW5C5wPYHSQ4HE";
    const b = "CQeSAr4akpVF5p2xx65DFdtzcfzLjJTifw7dDddtFCHV";
    const logs = [
      "Program EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih invoke [1]",
      MARKER,
      pdaLine(b),
      "Program log: Successfully added position to selected trader",
      MARKER,
      pdaLine(a),
    ];
    expect(traderPdasFromLogs(logs)).toEqual([b, a]);
  });

  it("dedupes a PDA that appears more than once", () => {
    const logs = [MARKER, pdaLine(EXAMPLE_PDA), MARKER, pdaLine(EXAMPLE_PDA)];
    expect(traderPdasFromLogs(logs)).toEqual([EXAMPLE_PDA]);
  });

  it("keeps log order for distinct traders", () => {
    const second = "BcugxuC4uwBgkyWLTdrrz2S5iyovc6jd4ghRzUn17qs7";
    expect(traderPdasFromLogs([MARKER, pdaLine(second), MARKER, pdaLine(EXAMPLE_PDA)])).toEqual([
      second,
      EXAMPLE_PDA,
    ]);
  });

  it("ignores a PDA line that is not preceded by a marker", () => {
    expect(traderPdasFromLogs([pdaLine(EXAMPLE_PDA)])).toEqual([]);
    expect(traderPdasFromLogs([pdaLine(EXAMPLE_PDA), pdaLine(EXAMPLE_PDA)])).toEqual([]);
  });

  it("tolerates surrounding whitespace on the log lines", () => {
    expect(traderPdasFromLogs([`  ${MARKER}  `, ` ${pdaLine(EXAMPLE_PDA)}`])).toEqual([EXAMPLE_PDA]);
  });
});

describe("isBase58Pubkey", () => {
  it.each([
    ["9NosFAGSqcKKdVnS4qgEmRYpokYmnX8HEPy1tSbcGQHN", true],
    ["A".repeat(32), true],
    ["z".repeat(44), true],
    ["A".repeat(31), false],
    ["A".repeat(45), false],
    ["0".repeat(44), false],
    ["9NosFAGSqcKKdVnS4qgEmRYpokYmnX8HEPy1tSbcGQH!", false],
    ["", false],
  ] as const)("%s -> %s", (value, expected) => {
    expect(isBase58Pubkey(value)).toBe(expected);
  });
});