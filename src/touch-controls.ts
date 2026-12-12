/**
 * Mobile / touch flight controls:
 *  - Bottom-left analog thumbstick: smooth 360° forward / backward / strafe left / right movement.
 *  - Bottom-right vertical buttons: ▲ ascend, ▼ descend / dive underwater, ↺ reset camera to plaza.
 *  - Multi-touch isolated (`pointerId` + `stopPropagation` + `touch-action: none`) so left thumb moves
 *    while right thumb simultaneously orbits the camera on the canvas.
 *  - Auto-shown on coarse-pointer / touch devices (and on first touch input on hybrid devices), with a
 *    toggle method so users can show or hide the pad anytime.
 */
export interface TouchControls {
  /** Normalized analog stick input: x ∈ [-1, 1] (strafe right), y ∈ [-1, 1] (forward). */
  readonly moveX: number;
  readonly moveY: number;
  /** Vertical button input: +1 up, -1 down, 0 idle. */
  readonly moveZ: number;
  /** True whenever any touch flight control is actively held. */
  readonly active: boolean;
  isVisible(): boolean;
  setVisible(on: boolean): void;
  toggle(): boolean;
}

export function buildTouchControls(onReset: () => void, initialVisible: boolean): TouchControls {
  const style = document.createElement('style');
  style.textContent = `
    #td-touch { position: fixed; inset: 0; pointer-events: none; z-index: 1; user-select: none; -webkit-user-select: none; }
    #td-touch.hidden { display: none; }
    #td-stick {
      position: fixed;
      left: max(18px, calc(env(safe-area-inset-left) + 14px));
      bottom: max(22px, calc(env(safe-area-inset-bottom) + 16px));
      width: 116px; height: 116px; border-radius: 50%;
      background: radial-gradient(circle at 50% 50%, #0e141b88 0%, #101822bb 100%);
      border: 1.5px solid #ffffff38;
      box-shadow: 0 4px 18px #00000055, inset 0 0 12px #7fb6ff1a;
      backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
      pointer-events: auto; touch-action: none;
      display: grid; place-items: center;
    }
    #td-stick::before {
      content: '▲'; position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
      font: 9px/1 system-ui, sans-serif; color: #ffffff55; pointer-events: none;
    }
    #td-stick::after {
      content: '▼'; position: absolute; bottom: 8px; left: 50%; transform: translateX(-50%);
      font: 9px/1 system-ui, sans-serif; color: #ffffff55; pointer-events: none;
    }
    .td-stick-lr {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: space-between;
      padding: 0 9px; font: 9px/1 system-ui, sans-serif; color: #ffffff55; pointer-events: none;
    }
    #td-knob {
      width: 46px; height: 46px; border-radius: 50%;
      background: radial-gradient(circle at 35% 30%, #a9d2ffdd, #2f6fbfdd);
      border: 1.5px solid #d4e9ffaa;
      box-shadow: 0 2px 10px #00000066;
      pointer-events: none; will-change: transform;
      transition: transform 90ms ease-out;
    }
    #td-stick.dragging #td-knob { transition: none; background: radial-gradient(circle at 35% 30%, #cfe6ff, #4287de); }
    #td-vpad {
      position: fixed;
      right: max(18px, calc(env(safe-area-inset-right) + 14px));
      bottom: max(22px, calc(env(safe-area-inset-bottom) + 16px));
      display: flex; flex-direction: column; gap: 10px; align-items: center;
      pointer-events: auto; touch-action: none;
    }
    .td-vbtn {
      width: 48px; height: 48px; border-radius: 50%;
      background: #101822bb; color: #e8edf3;
      border: 1.5px solid #ffffff38;
      box-shadow: 0 4px 14px #00000055;
      backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
      font: 700 15px/1 system-ui, sans-serif;
      display: grid; place-items: center; padding: 0;
      touch-action: none; cursor: pointer;
    }
    .td-vbtn.small { width: 38px; height: 38px; font-size: 14px; opacity: 0.88; }
    .td-vbtn.held { background: #2f6fbfdd; border-color: #9fd0ff; transform: scale(0.95); }
    @media (max-width: 760px) {
      /* Lift touch flight controls cleanly above the bottom tour bar + exhibit caption on phones */
      #td-stick { width: 102px; height: 102px; bottom: calc(max(8px, env(safe-area-inset-bottom)) + 78px); left: max(12px, env(safe-area-inset-left)); }
      #td-knob { width: 40px; height: 40px; }
      #td-vpad { bottom: calc(max(8px, env(safe-area-inset-bottom)) + 78px); right: max(12px, env(safe-area-inset-right)); gap: 8px; }
      .td-vbtn { width: 42px; height: 42px; font-size: 13px; }
      .td-vbtn.small { width: 34px; height: 34px; }
    }
    @media (orientation: landscape) and (max-height: 500px) {
      #td-stick { width: 92px; height: 92px; bottom: calc(max(8px, env(safe-area-inset-bottom)) + 44px); }
      #td-knob { width: 36px; height: 36px; }
      #td-vpad { bottom: calc(max(8px, env(safe-area-inset-bottom)) + 44px); gap: 6px; }
      .td-vbtn { width: 40px; height: 40px; font-size: 13px; }
      .td-vbtn.small { width: 32px; height: 32px; }
    }
  `;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'td-touch';
  if (!initialVisible) root.classList.add('hidden');
  root.innerHTML = `
    <div id="td-stick" aria-label="Move joystick">
      <div class="td-stick-lr"><span>◀</span><span>▶</span></div>
      <div id="td-knob"></div>
    </div>
    <div id="td-vpad">
      <button type="button" class="td-vbtn small" id="td-v-reset" title="Reset camera to plaza" aria-label="Reset camera">↺</button>
      <button type="button" class="td-vbtn" id="td-v-up" title="Move up" aria-label="Move up">▲</button>
      <button type="button" class="td-vbtn" id="td-v-down" title="Move down / dive underwater" aria-label="Move down">▼</button>
    </div>
  `;
  document.body.appendChild(root);

  const stick = root.querySelector('#td-stick') as HTMLDivElement;
  const knob = root.querySelector('#td-knob') as HTMLDivElement;
  const btnUp = root.querySelector('#td-v-up') as HTMLButtonElement;
  const btnDown = root.querySelector('#td-v-down') as HTMLButtonElement;
  const btnReset = root.querySelector('#td-v-reset') as HTMLButtonElement;

  let moveX = 0;
  let moveY = 0;
  let upHeld = false;
  let downHeld = false;
  let stickPtr = -1;
  let cx = 0;
  let cy = 0;
  let maxR = 36;

  const updateStick = (clientX: number, clientY: number) => {
    const dx = clientX - cx;
    const dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, maxR);
    const nx = dist > 1e-4 ? (dx / dist) * (clamped / maxR) : 0;
    const ny = dist > 1e-4 ? (dy / dist) * (clamped / maxR) : 0;
    const mag = Math.hypot(nx, ny);
    // Gentle 8% deadzone + smooth ramp so small deflections glide precisely while full push flies briskly
    if (mag < 0.08) {
      moveX = 0;
      moveY = 0;
    } else {
      const scaled = (mag - 0.08) / 0.92;
      const curve = scaled * (0.45 + 0.55 * scaled);
      moveX = (nx / mag) * curve;
      moveY = -(ny / mag) * curve; // up on screen = forward (+1)
    }
    knob.style.transform = `translate3d(${nx * maxR}px, ${ny * maxR}px, 0)`;
  };

  stick.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (stickPtr !== -1) return;
    stickPtr = e.pointerId;
    const r = stick.getBoundingClientRect();
    cx = r.left + r.width * 0.5;
    cy = r.top + r.height * 0.5;
    maxR = r.width * 0.34;
    stick.classList.add('dragging');
    try { stick.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    updateStick(e.clientX, e.clientY);
  });
  stick.addEventListener('pointermove', (e) => {
    if (e.pointerId !== stickPtr) return;
    e.stopPropagation();
    updateStick(e.clientX, e.clientY);
  });
  const releaseStick = (e: PointerEvent) => {
    if (e.pointerId !== stickPtr) return;
    e.stopPropagation();
    stickPtr = -1;
    moveX = 0;
    moveY = 0;
    stick.classList.remove('dragging');
    knob.style.transform = 'translate3d(0, 0, 0)';
    try { stick.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  stick.addEventListener('pointerup', releaseStick);
  stick.addEventListener('pointercancel', releaseStick);

  const bindHold = (el: HTMLButtonElement, setHeld: (v: boolean) => void) => {
    let ptr = -1;
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      ptr = e.pointerId;
      setHeld(true);
      el.classList.add('held');
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== ptr) return;
      e.stopPropagation();
      ptr = -1;
      setHeld(false);
      el.classList.remove('held');
      try { el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };
  bindHold(btnUp, (v) => { upHeld = v; });
  bindHold(btnDown, (v) => { downHeld = v; });
  btnReset.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
  btnReset.addEventListener('click', (e) => { e.stopPropagation(); onReset(); });

  // Clear stuck inputs on blur / visibility change
  const clearAll = () => {
    stickPtr = -1;
    moveX = 0; moveY = 0; upHeld = false; downHeld = false;
    stick.classList.remove('dragging');
    knob.style.transform = 'translate3d(0, 0, 0)';
    btnUp.classList.remove('held');
    btnDown.classList.remove('held');
  };
  addEventListener('blur', clearAll);

  // If a hybrid tablet/laptop user touches the screen for the first time, auto-reveal the touch pad once.
  let userToggled = false;
  if (!initialVisible) {
    const onFirstTouch = () => {
      if (!userToggled) root.classList.remove('hidden');
      removeEventListener('touchstart', onFirstTouch);
    };
    addEventListener('touchstart', onFirstTouch, { passive: true });
  }

  return {
    get moveX() { return moveX; },
    get moveY() { return moveY; },
    get moveZ() { return (upHeld ? 1 : 0) - (downHeld ? 1 : 0); },
    get active() { return moveX !== 0 || moveY !== 0 || upHeld || downHeld; },
    isVisible() { return !root.classList.contains('hidden'); },
    setVisible(on: boolean) {
      userToggled = true;
      root.classList.toggle('hidden', !on);
      if (!on) clearAll();
    },
    toggle() {
      const next = root.classList.contains('hidden');
      userToggled = true;
      root.classList.toggle('hidden', !next);
      if (!next) clearAll();
      return next;
    },
  };
}
