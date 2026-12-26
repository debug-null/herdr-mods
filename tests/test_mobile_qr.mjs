import assert from "node:assert/strict";
import test from "node:test";
import { encodeQr, qrToRuns, qrToSvg } from "../mobile/qr.mjs";

function assertFinder(modules, top, left) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const expected = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      assert.equal(modules[top + r][left + c], expected, `finder mismatch at (${top + r},${left + c})`);
    }
  }
}

test("encodeQr handles short, pairing-URL, and long payloads", () => {
  const cases = [
    ["hello", 1],
    ["https://relay.weilai.info/c/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG/#p=AbCdEfGhIjKlMnOpQrStUvWx", 5],
    ["https://relay.example.com/c/" + "a".repeat(60) + "/#p=" + "b".repeat(120), 9],
  ];

  for (const [text, minVersion] of cases) {
    const qr = encodeQr(text);
    assert.ok(qr.version >= minVersion && qr.version <= 10, `unexpected version ${qr.version}`);
    assert.equal(qr.size, qr.version * 4 + 17);
    assert.equal(qr.modules.length, qr.size);
    assert.equal(qr.modules[0].length, qr.size);

    // Finder patterns at 3 corners
    assertFinder(qr.modules, 0, 0);
    assertFinder(qr.modules, 0, qr.size - 7);
    assertFinder(qr.modules, qr.size - 7, 0);

    // Timing patterns on row 6 / col 6
    for (let i = 8; i < qr.size - 8; i++) {
      assert.equal(qr.modules[6][i], i % 2 === 0);
      assert.equal(qr.modules[i][6], i % 2 === 0);
    }

    // Dark module
    assert.equal(qr.modules[4 * qr.version + 9][8], true);

    // Run-length encoding round-trips losslessly
    const rle = qrToRuns(qr);
    assert.equal(rle.size, qr.size);
    for (let r = 0; r < qr.size; r++) {
      const rebuilt = new Array(qr.size).fill(false);
      for (const [x, len] of rle.rows[r]) {
        for (let k = 0; k < len; k++) rebuilt[x + k] = true;
      }
      assert.deepEqual(rebuilt, qr.modules[r]);
    }

    // SVG output includes viewBox and quiet zone
    const svg = qrToSvg(qr, 4);
    assert.ok(svg.includes(`viewBox="0 0 ${qr.size + 8} ${qr.size + 8}"`));
    assert.ok(svg.includes("<path d="));
  }
});

test("encodeQr rejects payloads exceeding version 10-L capacity", () => {
  assert.throws(() => encodeQr("x".repeat(280)), /too long/i);
});
