// Environment values sealed with OpenBao Transit (lib/thinx/envseal.js). No OpenBao: the
// deterministic FakeTransit stands in, with real TransitError failures. Values are synthetic
// and no assertion message prints one.

const expect = require("chai").expect;
const EnvSeal = require("../../lib/thinx/envseal");
const Transit = require("../../lib/thinx/transit");
const FakeTransit = require("../fixtures/fake-transit.js");

const MASK = EnvSeal.MASK;

describe("EnvSeal", function () {

  let transit;
  let seal;

  beforeEach(function () {
    transit = new FakeTransit();
    seal = new EnvSeal({ transit });
  });

  it("seals a value into ciphertext that does not contain it and opens it again", async function () {
    const ct = await seal.seal("val-envseal-pass");
    expect(EnvSeal.isSealed(ct)).to.equal(true);
    expect(ct.indexOf("val-envseal-pass")).to.equal(-1);
    expect((await seal.open(ct)) === "val-envseal-pass").to.equal(true);
  });

  it("stores numbers and booleans as text, the empty string as itself", async function () {
    expect(await seal.open(await seal.seal(300))).to.equal("300");
    expect(await seal.open(await seal.seal(true))).to.equal("true");
    expect(await seal.seal("")).to.equal("");
    expect(transit.calls.encrypt).to.equal(2);
  });

  it("refuses objects, arrays, null, non-finite numbers and client-made ciphertext", async function () {
    for (const bad of [{}, [], null, undefined, NaN, Infinity, "vault:v1:Zm9v"]) {
      let reason = null;
      try { await seal.seal(bad); } catch (e) { reason = e.reason; }
      expect(reason).to.equal("invalid_value");
    }
    expect(transit.calls.encrypt).to.equal(0);
  });

  it("opens legacy plaintext values as they are, without a Transit call", async function () {
    expect(await seal.open("val-envseal-legacy")).to.equal("val-envseal-legacy");
    expect(await seal.open(42)).to.equal("42");
    expect(transit.calls.decrypt).to.equal(0);
  });

  it("openMap answers a prototype-free map and skips prototype names", async function () {
    const stored = JSON.parse('{"__proto__": "x", "A": "' + (await seal.seal("one")) + '", "B": "legacy"}');
    const out = await seal.openMap(stored);
    expect(Object.getPrototypeOf(out)).to.equal(null);
    expect(Object.keys(out)).to.deep.equal(["A", "B"]);
    expect(out.A === "one" && out.B === "legacy").to.equal(true);
  });

  it("openMap rejects the whole map when one value cannot be opened", async function () {
    const stored = { A: await seal.seal("one"), B: await seal.seal("two") };
    const down = new EnvSeal({ transit: new FakeTransit({ failReason: "sealed", failOps: ["decrypt"] }) });
    let err = null;
    try { await down.openMap(stored); } catch (e) { err = e; }
    expect(err).to.be.instanceOf(Transit.TransitError);
    expect(err.reason).to.equal("sealed");
  });

  it("a ciphertext issued for another key (or owner) is refused, never opened", async function () {
    const other = new EnvSeal({ transit: new FakeTransit() });
    const foreign = await other.seal("val-envseal-foreign");
    let reason = null;
    try { await seal.open(foreign); } catch (e) { reason = e.reason; }
    expect(reason).to.equal("bad_ciphertext");
  });

  describe("sealMap", function () {

    it("seals new values, keeps a MASKed stored ciphertext as is and drops names not sent", async function () {
      const kept = await seal.seal("val-envseal-ssid");
      const current = { THINX_ENV_SSID: kept, THINX_ENV_PASS: await seal.seal("old"), GONE: await seal.seal("x") };
      const out = await seal.sealMap({ THINX_ENV_SSID: MASK, THINX_ENV_PASS: "new" }, current);
      expect(Object.keys(out)).to.deep.equal(["THINX_ENV_SSID", "THINX_ENV_PASS"]);
      expect(out.THINX_ENV_SSID).to.equal(kept);
      expect(EnvSeal.isSealed(out.THINX_ENV_PASS)).to.equal(true);
      expect((await seal.open(out.THINX_ENV_PASS)) === "new").to.equal(true);
    });

    it("seals a MASKed legacy plaintext value instead of keeping it in the clear", async function () {
      const out = await seal.sealMap({ ssid: MASK }, { ssid: "val-envseal-legacy" });
      expect(EnvSeal.isSealed(out.ssid)).to.equal(true);
      expect((await seal.open(out.ssid)) === "val-envseal-legacy").to.equal(true);
    });

    it("refuses MASK for a name with nothing stored, invalid names and non-objects", async function () {
      const cases = [
        [{ NEW: MASK }, {}, "masked_value_not_stored"],
        [JSON.parse('{"__proto__": "x"}'), {}, "invalid_name"],
        [{ " ": "x" }, {}, "invalid_name"],
        [["a"], {}, "invalid_environment"],
        [null, {}, "invalid_environment"],
        [{ A: { nested: 1 } }, {}, "invalid_value"]
      ];
      for (const [next, current, expected] of cases) {
        let reason = null;
        try { await seal.sealMap(next, current); } catch (e) { reason = e.reason; }
        expect(reason).to.equal(expected);
      }
    });

    it("an empty map clears the environment", async function () {
      expect(await seal.sealMap({}, { A: await seal.seal("x") })).to.deep.equal({});
    });

    it("a key service failure rejects with the Transit reason and returns nothing", async function () {
      const down = new EnvSeal({ transit: new FakeTransit({ failReason: "unreachable" }) });
      let err = null;
      try { await down.sealMap({ A: "x" }, {}); } catch (e) { err = e; }
      expect(err.reason).to.equal("unreachable");
    });
  });

  it("masked() answers names with MASK only", function () {
    expect(EnvSeal.masked({ A: "vault:v1:x", B: "plain" })).to.deep.equal({ A: MASK, B: MASK });
    expect(EnvSeal.masked(null)).to.deep.equal({});
  });

  it("the Transit client accepts only known keys and keeps thinx-deploy-keys as the default", function () {
    expect(new Transit({ addr: "", caFile: "" }).key).to.equal("thinx-deploy-keys");
    expect(new Transit({ key: "thinx-owner-env", addr: "", caFile: "" }).key).to.equal("thinx-owner-env");
    expect(() => new Transit({ key: "../sys/policy" })).to.throw();
    expect(Transit.sharedFor("thinx-deploy-keys")).to.equal(Transit.shared());
  });
});
