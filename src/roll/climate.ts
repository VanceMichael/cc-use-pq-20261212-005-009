import { identifier, integer, MAX_MINUTE, MAX_SAMPLES, short, temperature, word } from "./wire.js";

export interface Sample {
  temp: number;
  humidity: number;
}
export interface Climate {
  probe: string;
  start: number;
  step: number;
  samples: Sample[];
}

function moisture(value: number) {
  return integer(value, 0, 1000, "humidity");
}

function point(sample: Sample) {
  const value = Buffer.alloc(4);
  value.writeInt16LE(temperature(sample.temp));
  value.writeUInt16LE(moisture(sample.humidity), 2);
  return value;
}

function measure(delta: number, subject: string) {
  return integer(delta, -1000, 1000, subject);
}

function signed(raw: number) {
  const value = Buffer.alloc(2);
  value.writeInt16LE(raw);
  return value;
}

function validateTiming(start: number, step: number, size: number) {
  integer(start, 0, MAX_MINUTE, "start minute");
  integer(step, 1, 60, "sample period");
  integer(size, 1, MAX_SAMPLES, "sample count");
  if ((size - 1) * step > MAX_MINUTE - start) {
    throw new RangeError("climate section exceeds time horizon");
  }
}

export function encodeClimate(climate: Climate, delta: boolean) {
  const probe = Buffer.from(identifier(climate.probe), "ascii");
  const size = climate.samples.length;
  validateTiming(climate.start, climate.step, size);
  const output = [
    Buffer.from([probe.length]), probe, word(climate.start, "start"), short(climate.step, "period"),
    short(size, "length"), point(climate.samples[0]),
  ];
  for (let n = 1; n < size; n++) {
    const sample = climate.samples[n];
    const prior = climate.samples[n - 1];
    if (delta) {
      temperature(sample.temp);
      moisture(sample.humidity);
      output.push(signed(measure(sample.temp - prior.temp, "temperature change")),
        signed(measure(sample.humidity - prior.humidity, "humidity change")));
    } else {
      output.push(point(sample));
    }
  }
  return Buffer.concat(output);
}

export function decodeClimate(raw: Buffer, delta: boolean): Climate {
  const bytes = raw[0];
  if (!bytes || bytes > 24 || raw.length < bytes + 13) {
    throw new RangeError("invalid sample header");
  }
  const probeBytes = raw.subarray(1, bytes + 1);
  if (probeBytes.some(x => x > 127)) {
    throw new RangeError("probe identifier is not ASCII");
  }
  const probe = identifier(probeBytes.toString("ascii"));
  const header = bytes + 1;
  const start = raw.readUInt32LE(header);
  const step = raw.readUInt16LE(header + 4);
  const count = raw.readUInt16LE(header + 6);
  validateTiming(start, step, count);
  const data = header + 8;
  if (raw.length - data !== count * 4) {
    throw new RangeError("sample period does not match payload");
  }
  const samples: Sample[] = [];
  for (let n = 0; n < count; n++) {
    const offset = data + n * 4;
    const first = raw.readInt16LE(offset);
    const second = delta && n ? raw.readInt16LE(offset + 2) : raw.readUInt16LE(offset + 2);
    const prior = samples[n - 1];
    const temp = delta && prior ? prior.temp + measure(first, "temperature change") : first;
    const humidity = delta && prior ? prior.humidity + measure(second, "humidity change") : second;
    samples.push({ temp: temperature(temp), humidity: moisture(humidity) });
  }
  return { probe, start, step, samples };
}
