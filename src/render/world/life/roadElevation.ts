import { StaticGrid } from '../../../core/life/grid.ts';
import type { GroundModel } from '../../../world/ground.ts';
import type { RoadData } from '../../../world/schema.ts';

interface RoadSegment {
  ax: number;
  az: number;
  ay: number;
  dx: number;
  dz: number;
  dy: number;
  length2: number;
  halfWidth: number;
}

const ROAD_LEVEL_THRESHOLD = 1.5;

/** Samples only elevated, mapped road decks; ordinary traffic keeps using the ground surface. */
export class RoadElevationSampler {
  private readonly segments: RoadSegment[] = [];
  private readonly grid = new StaticGrid(16);
  private readonly visited: Uint32Array;
  private readonly searchRadius: number;
  private stamp = 0;
  private qx = 0;
  private qz = 0;
  private qYaw = 0;
  private bestScore = Infinity;
  private bestY = 0;
  private readonly inspect = (id: number): void => {
    if (this.visited[id] === this.stamp) return;
    this.visited[id] = this.stamp;
    const seg = this.segments[id];
    const len = Math.sqrt(seg.length2) || 1;
    const along = Math.max(0, Math.min(1, ((this.qx - seg.ax) * seg.dx + (this.qz - seg.az) * seg.dz) / seg.length2));
    const x = seg.ax + seg.dx * along;
    const z = seg.az + seg.dz * along;
    const ex = this.qx - x, ez = this.qz - z;
    const d2 = ex * ex + ez * ez;
    if (d2 > (seg.halfWidth + 1.5) ** 2) return;
    const alignment = Math.abs((-Math.sin(this.qYaw) * seg.dx - Math.cos(this.qYaw) * seg.dz) / len);
    if (alignment < 0.65) return;
    const score = d2 + (1 - alignment) * 8;
    if (score >= this.bestScore) return;
    this.bestScore = score;
    this.bestY = seg.ay + seg.dy * along;
  };

  constructor(roads: readonly RoadData[], ground: Pick<GroundModel, 'heightAt'>) {
    let maxHalfWidth = 0;
    for (const road of roads) {
      if (road.tunnel) continue;
      const halfWidth = Math.max(1.1, road.width * 0.5);
      for (let i = 1; i < road.points.length; i++) {
        const a = road.points[i - 1], b = road.points[i];
        const dx = b[0] - a[0], dz = b[2] - a[2];
        if (dx * dx + dz * dz < 1e-6) continue;
        const mx = (a[0] + b[0]) * 0.5, mz = (a[2] + b[2]) * 0.5;
        const explicitlyElevated = road.bridge || (road.layer ?? 0) > 0;
        const profileLift = Math.max(
          a[1] - ground.heightAt(a[0], a[2]),
          b[1] - ground.heightAt(b[0], b[2]),
          (a[1] + b[1]) * 0.5 - ground.heightAt(mx, mz),
        );
        if (!explicitlyElevated && profileLift < ROAD_LEVEL_THRESHOLD) continue;
        const id = this.segments.length;
        this.segments.push({ ax: a[0], az: a[2], ay: a[1], dx, dz, dy: b[1] - a[1], length2: dx * dx + dz * dz, halfWidth });
        this.grid.insertBox(id, a[0], a[2], b[0], b[2]);
        maxHalfWidth = Math.max(maxHalfWidth, halfWidth + 1.5);
      }
    }
    this.visited = new Uint32Array(this.segments.length);
    this.searchRadius = maxHalfWidth;
  }

  heightAt(x: number, z: number, yaw: number, fallback: number): number {
    if (this.segments.length === 0) return fallback;
    this.stamp++;
    if (this.stamp === 0) {
      this.visited.fill(0);
      this.stamp = 1;
    }
    this.qx = x;
    this.qz = z;
    this.qYaw = yaw;
    this.bestScore = Infinity;
    this.bestY = fallback;
    this.grid.query(x, z, this.searchRadius, this.inspect);
    return this.bestY;
  }
}
