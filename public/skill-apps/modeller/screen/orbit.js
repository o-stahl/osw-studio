// Turning the camera around a point with the pointer: drag turns, the wheel or a pinch zooms, a
// drag with the right button or with Shift moves the point. The arrow keys turn and + and - zoom,
// for a keyboard. It holds the view; whoever draws is told through `onChange`.

import * as THREE from 'three';

const MIN_POLAR = 0.02;
const MAX_POLAR = Math.PI - 0.02;

export class Orbit {
  constructor(camera, element, onChange) {
    this.camera = camera;
    this.element = element;
    this.onChange = onChange;
    this.target = new THREE.Vector3();
    this.radius = 5;
    this.azimuth = 0;
    this.polar = 1;
    this.limits = [0.01, 1000];
    /** Whether the pointer moved far enough since it went down to count as a drag. */
    this.dragged = false;
    this.pointers = new Map();
    this.pinch = 0;
    /** Off while something else has the pointer (dragging an object). */
    this.enabled = true;

    this.down = this.down.bind(this);
    this.move = this.move.bind(this);
    this.up = this.up.bind(this);
    this.wheel = this.wheel.bind(this);
    this.key = this.key.bind(this);
    element.addEventListener('pointerdown', this.down);
    element.addEventListener('pointermove', this.move);
    element.addEventListener('pointerup', this.up);
    element.addEventListener('pointercancel', this.up);
    element.addEventListener('wheel', this.wheel, { passive: false });
    element.addEventListener('keydown', this.key);
    element.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** Takes the view the camera has now, looking at `target`. */
  set(target) {
    this.target.copy(target);
    const offset = this.camera.position.clone().sub(target);
    this.radius = Math.max(offset.length(), 1e-6);
    this.polar = Math.min(Math.max(Math.acos(Math.min(Math.max(offset.y / this.radius, -1), 1)), MIN_POLAR), MAX_POLAR);
    this.azimuth = Math.atan2(offset.x, offset.z);
  }

  /** How near and how far the camera may go. */
  limit(near, far) {
    this.limits = [near, far];
  }

  apply() {
    const s = Math.sin(this.polar);
    this.camera.position.set(
      this.target.x + this.radius * s * Math.sin(this.azimuth),
      this.target.y + this.radius * Math.cos(this.polar),
      this.target.z + this.radius * s * Math.cos(this.azimuth),
    );
    this.camera.lookAt(this.target);
    this.onChange();
  }

  turn(dAzimuth, dPolar) {
    this.azimuth += dAzimuth;
    this.polar = Math.min(Math.max(this.polar + dPolar, MIN_POLAR), MAX_POLAR);
    this.apply();
  }

  zoom(factor) {
    this.radius = Math.min(Math.max(this.radius * factor, this.limits[0]), this.limits[1]);
    this.apply();
  }

  /** Moves the point looked at, by pixels on screen. */
  pan(dx, dy) {
    const height = this.element.clientHeight || 1;
    const perPixel = (2 * this.radius * Math.tan((this.camera.fov * Math.PI) / 360)) / height;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    this.target.addScaledVector(right, -dx * perPixel).addScaledVector(up, dy * perPixel);
    this.apply();
  }

  down(e) {
    if (!this.enabled) return;
    this.element.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, button: e.button, shift: e.shiftKey });
    if (this.pointers.size === 1) this.dragged = false;
    if (this.pointers.size === 2) this.pinch = this.spread();
  }

  spread() {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  move(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p || !this.enabled) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) > 4) this.dragged = true;
    if (this.pointers.size === 2) {
      const now = this.spread();
      if (this.pinch > 0 && now > 0) this.zoom(this.pinch / now);
      this.pinch = now;
      this.pan(dx / 2, dy / 2);
      return;
    }
    if (!this.dragged) return;
    if (p.button === 2 || p.button === 1 || p.shift) {
      this.pan(dx, dy);
    } else {
      const height = this.element.clientHeight || 1;
      this.turn((-dx * 2 * Math.PI) / height, (-dy * Math.PI) / height);
    }
  }

  up(e) {
    this.pointers.delete(e.pointerId);
    if (this.element.hasPointerCapture(e.pointerId)) this.element.releasePointerCapture(e.pointerId);
  }

  wheel(e) {
    e.preventDefault();
    const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.zoom(Math.exp(Math.min(Math.max(step, -200), 200) * 0.0015));
  }

  key(e) {
    const turn = Math.PI / 24;
    if (e.key === 'ArrowLeft') this.turn(-turn, 0);
    else if (e.key === 'ArrowRight') this.turn(turn, 0);
    else if (e.key === 'ArrowUp') this.turn(0, -turn);
    else if (e.key === 'ArrowDown') this.turn(0, turn);
    else if (e.key === '+' || e.key === '=') this.zoom(0.85);
    else if (e.key === '-' || e.key === '_') this.zoom(1 / 0.85);
    else return;
    e.preventDefault();
  }
}
