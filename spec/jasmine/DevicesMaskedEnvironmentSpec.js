const expect = require('chai').expect;
const Devices = require("../../lib/thinx/devices");

// Device environment values are OpenBao Transit ciphertext at rest (lib/thinx/envseal.js),
// so the device list answers every name with the same mask and never a value or a part of one.
describe("Devices#maskedEnvironment", function () {

  const mask = (environment) => Devices.prototype.maskedEnvironment.call({}, { environment: environment });

  it("masks every value, WiFi or not, completely", function () {
    const out = mask({ ssid: "ExampleNet", pass: "hunter22", console: "true", THINX_ENV_SSID: "vault:v1:abcd", PASSTHROUGH: "on" });
    expect(out).to.deep.equal({ ssid: "*****", pass: "*****", console: "*****", THINX_ENV_SSID: "*****", PASSTHROUGH: "*****" });
  });

  it("masks empty and non-string values too", function () {
    expect(mask({ pass: "", ssid: 42, flag: true })).to.deep.equal({ pass: "*****", ssid: "*****", flag: "*****" });
  });

  it("does not modify the stored device environment", function () {
    const dvc = { environment: { THINX_ENV_SSID: "vault:v1:abcd", pass: "hunter22" } };
    const out = Devices.prototype.maskedEnvironment.call({}, dvc);
    expect(out).to.not.equal(dvc.environment);
    expect(dvc.environment).to.deep.equal({ THINX_ENV_SSID: "vault:v1:abcd", pass: "hunter22" });
  });

  it("returns an empty object for a missing or malformed environment", function () {
    expect(mask(undefined)).to.deep.equal({});
    expect(mask(null)).to.deep.equal({});
    expect(mask("ssid=x")).to.deep.equal({});
    expect(mask(["ssid"])).to.deep.equal({});
    expect(Devices.prototype.maskedEnvironment.call({}, null)).to.deep.equal({});
  });
});
