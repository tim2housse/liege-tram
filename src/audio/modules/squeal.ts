/**
 * Flange/curve squeal (narrow unstable resonances), wheel slip/slide, sanding, magnetic track brake grind.
 * Squeal = three non-harmonic sine partials (wheel modes) with noise-driven pitch drift and stick-slip amplitude
 * modulation, plus a high resonant noise band for flange noise.
 */
import type { SimEvent } from '../../core/contracts.ts';
import type { Buffers } from '../buffers.ts';
import { Sm } from '../graph.ts';
import { smoothstep, squealLevel } from '../mapping.ts';
import type { AudioModule, Rig } from '../module.ts';

export function createSqueal(rig: Rig, bufs: Buffers): AudioModule {
  const { kit, buses } = rig;
  const ctx = kit.ctx;
  const sqOut = buses.tramOut('squeal', { cab: 0.3, ext: 1.0, path: 'body', extPos: 'mid' });
  const sqMaster = kit.gain(0);
  sqMaster.connect(sqOut);
  const sqM = new Sm(sqMaster.gain, ctx, 0, 1e-4);

  const partials = [
    { f: 2380, a: 1.0 },
    { f: 3790, a: 0.55 },
    { f: 5210, a: 0.3 },
  ].map((p, i) => {
    const o = kit.osc('sine', p.f);
    const g = kit.gain(0);
    // pitch instability: lowpassed noise -> frequency
    const fm = kit.band(i % 2 ? 'pink' : 'pink2', 'lowpass', 22, 0.7, 0);
    const fmG = kit.gain(0);
    fm.g.connect(fmG);
    fmG.gain.value = 650 + i * 250;
    fm.g.gain.value = 1;
    fmG.connect(o.frequency);
    // stick-slip amplitude flutter
    const am = kit.band('pink2', 'bandpass', 11 + i * 5, 1.2, 1);
    const amG = kit.gain(1.6 * p.a);
    am.g.connect(amG).connect(g.gain);
    g.gain.value = 0;
    o.connect(g).connect(sqMaster);
    return { o, g, base: p.a, f: new Sm(o.frequency, ctx, p.f, 1e-3), a: new Sm(g.gain, ctx, 0, 1e-4), amG };
  });
  // flange noise: resonant band 5-9 kHz, intermittent
  const flange = kit.band('white', 'bandpass', 6200, 6, 0);
  flange.g.connect(sqMaster);
  const flangeA = new Sm(flange.g.gain, ctx, 0, 1e-4);

  // slip / slide
  const slipOut = buses.tramOut('slip', { cab: 0.7, ext: 0.8, path: 'body' });
  const slipBand = kit.band('white', 'bandpass', 1500, 1.1, 1);
  const slipAM = kit.gain(0.5);
  const slipLFO = kit.osc('sawtooth', 52);
  const slipLFOG = kit.gain(0.4);
  slipLFO.connect(slipLFOG).connect(slipAM.gain);
  const slipRum = kit.band('pink', 'bandpass', 260, 1.5, 0.6);
  const slipG = kit.gain(0);
  slipBand.g.connect(slipAM).connect(slipG);
  slipRum.g.connect(slipG);
  slipG.connect(slipOut);
  const slipA = new Sm(slipG.gain, ctx, 0, 1e-4);
  const slipLF = new Sm(slipLFO.frequency, ctx, 52, 1e-3);

  // sanding
  const sandOut = buses.tramOut('sanding', { cab: 0.6, ext: 0.7, path: 'body', extPos: 'front' });
  const sandHiss = kit.band('white', 'bandpass', 5200, 0.9, 0);
  sandHiss.g.connect(sandOut);
  const sandGrit = kit.loop(bufs.gravel(), 1.5);
  const sandGritHP = kit.filt('highpass', 3200, 0.7);
  const sandGritG = kit.gain(0);
  sandGrit.connect(sandGritHP).connect(sandGritG).connect(sandOut);
  const sandA = new Sm(sandHiss.g.gain, ctx, 0, 1e-4);
  const sandGA = new Sm(sandGritG.gain, ctx, 0, 1e-4);

  // magnetic track brake grind
  const tbOut = buses.tramOut('trackBrake', { cab: 0.8, ext: 0.9, path: 'body' });
  const tbBand = kit.band('pink', 'bandpass', 360, 1.4, 1);
  const tbAM = kit.gain(0.5);
  const tbLFO = kit.osc('sawtooth', 27);
  const tbLFOG = kit.gain(0.45);
  tbLFO.connect(tbLFOG).connect(tbAM.gain);
  const tbScrape = kit.band('white2', 'bandpass', 1900, 4, 0.5);
  const tbG = kit.gain(0);
  tbBand.g.connect(tbAM).connect(tbG);
  tbScrape.g.connect(tbG);
  tbG.connect(tbOut);
  const tbA = new Sm(tbG.gain, ctx, 0, 1e-4);
  const tbLF = new Sm(tbLFO.frequency, ctx, 27, 1e-3);

  return {
    update(f, d) {
      const s = f.tram;
      const lv = squealLevel(s.squeal, s.v);
      sqM.set(lv * 0.4, lv > 0 ? 0.04 : 0.12);
      const sp = 0.96 + 0.08 * Math.min(1, d.speed / 8);
      for (const p of partials) {
        p.f.set(p.base === 1 ? 2380 * sp : p.base === 0.55 ? 3790 * sp : 5210 * sp, 0.1);
        p.a.set(lv > 0.01 ? 0.5 * p.base : 0, 0.06);
      }
      flangeA.set(lv * 0.5 * smoothstep(0.35, 0.9, s.squeal), 0.08);

      slipA.set(Math.pow(Math.min(1, s.slip), 0.8) * 0.14 * smoothstep(0.1, 1, d.speed), 0.05);
      slipLF.set(30 + 40 * Math.min(1, d.speed / 10), 0.1);

      const sandOn = s.sanding ? 1 : 0;
      sandA.set(sandOn * 0.06, sandOn ? 0.06 : 0.2);
      sandGA.set(sandOn * 0.12 * smoothstep(0.2, 3, d.speed), sandOn ? 0.06 : 0.2);

      const tb = s.trackBrakeApplied || f.controls.trackBrake ? 1 : 0;
      tbA.set(tb * 0.12 * smoothstep(0.15, 3, d.speed), tb ? 0.06 : 0.25);
      tbLF.set(14 + 5 * d.speed, 0.1);
    },
    onEvent(e: SimEvent, d) {
      if (e.type === 'sanding') {
        kit.shot(bufs.latch(), sandOut, d.now, 0.4);
        kit.shot(e.on ? bufs.valve() : bufs.pssht(), sandOut, d.now + 0.02, e.on ? 0.3 : 0.2);
      } else if (e.type === 'trackBrake') {
        kit.shot(e.on ? bufs.trackBrakeOn() : bufs.trackBrakeOff(), tbOut, d.now, e.on ? 1.0 : 0.7);
      }
    },
  };
}
