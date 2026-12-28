"""
core/avatar.py — Cute Animated Girl HUD Avatar (Riya) for Boss.

Features:
  * Expressive Cute Anime/Stylized Girl character with flowing hair physics
  * Warm smiling expression when idle/listening, full viseme lip-sync when speaking
  * Large expressive eyes with eyelashes, multi-ring glowing irises, starlight catchlights, and natural blinking
  * Professional executive blazer & glowing AI headset accessories
  * Working / Thinking mode with holographic smart-glasses & animated data streams
  * 100% pure QPainter vector rendering — smooth 60 FPS on any machine
"""

from __future__ import annotations

import math
import random

from PyQt6.QtCore import QLineF, QPointF, QRectF, Qt
from PyQt6.QtGui import (
    QBrush,
    QColor,
    QFont,
    QLinearGradient,
    QPainter,
    QPainterPath,
    QPen,
    QPolygonF,
    QRadialGradient,
)

_TAU_OPEN = 0.022
_TAU_SHUT = 0.012
_TAU_REST = 0.055
_TAU_SHAPE = 0.018
_MIC_FLOOR = 0.14
_CLOSE_FRAC = 0.10


def _rate(dt: float, tau: float) -> float:
    return 1.0 - math.exp(-dt / tau)


def _c(col: QColor, a: float) -> QColor:
    q = QColor(col)
    q.setAlpha(int(max(0.0, min(255.0, a))))
    return q


def _blend(c1: QColor, c2: QColor, t: float) -> QColor:
    f = max(0.0, min(1.0, float(t)))
    return QColor(
        int(c1.red() + (c2.red() - c1.red()) * f),
        int(c1.green() + (c2.green() - c1.green()) * f),
        int(c1.blue() + (c2.blue() - c1.blue()) * f),
    )


class HoloAvatar:
    """Cute Animated Girl Avatar (Riya) — motion, acting, smiling, professional & working modes."""

    shaded = True
    SPAN = 2.45

    def __init__(self) -> None:
        self._t = 0.0
        self._sway = 0.0
        self._yaw = 0.0
        self._pitch = 0.0
        self._roll = 0.0
        self._breath = 0.0
        self._mouth = 0.0
        self._glow = 0.0
        self._scan = -1.6
        self._blink = 0.0
        self._blink_at = 2.8

        # Smiling & acting state
        self._smile = 0.85          # Warm cute smile baseline (0..1)
        self._happy_squint = 0.0    # Occasional cute happy eye-smile
        self._happy_until = 0.0
        self._next_act_at = 4.5
        self._work_blend = 0.0      # 0 = normal, 1 = professional working smart-glasses mode

        # Expression & gaze
        self._amp_slow = 0.0
        self._expr = 0.0
        self._expr_tgt = 0.0
        self._expr_at = 0.0
        self._brow = 0.0
        self._emph = 0.0
        self._gaze = [0.0, 0.0]
        self._gaze_tgt = [0.0, 0.0]
        self._gaze_at = 0.0
        self._gaze_bias = [0.0, 0.0]
        self._bias_tgt = [0.0, 0.0]
        self._bias_at = 0.0
        self._lids = 1.0
        self._brow_bias = 0.0
        self._glance = None
        self._state = "LISTENING"

        # Viseme
        self._v_open = 1.0
        self._v_wide = 0.0
        self._wide = 0.0
        self._v_peak = 0.18

        # Ambient floating sparkles
        self._sparkles = [
            {
                "angle": random.uniform(0, math.tau),
                "dist": random.uniform(0.95, 1.55),
                "speed": random.uniform(0.25, 0.65),
                "size": random.uniform(2.0, 4.5),
                "phase": random.uniform(0, math.tau),
            }
            for _ in range(14)
        ]

    def _mouth_step(
        self,
        dt: float,
        amp: float,
        live: bool,
        v_open: float | None,
        v_level: float | None,
    ) -> None:
        if v_open is None:
            shape = 1.0
        else:
            self._v_open += (v_open - self._v_open) * _rate(dt, _TAU_SHAPE)
            shape = self._v_open

        if v_level is None:
            gated = max(0.0, (amp - _MIC_FLOOR) / (1.0 - _MIC_FLOOR))
            drive = (gated ** 0.6) * (shape ** 0.75)
        else:
            self._v_peak = max(v_level, self._v_peak - dt * 0.55)
            ref = max(0.18, self._v_peak)
            q = (v_level - _CLOSE_FRAC * ref) / (ref * (1.0 - _CLOSE_FRAC))
            drive = max(0.0, min(1.0, q)) ** 0.85 * (shape ** 0.75)

        target = min(1.0, drive) if live else 0.0
        if target > self._mouth:
            tau = _TAU_OPEN
        elif live:
            tau = _TAU_SHUT
        else:
            tau = _TAU_REST
        self._mouth += (target - self._mouth) * _rate(dt, tau)
        if self._mouth < 0.002:
            self._mouth = 0.0

    def step(
        self,
        dt: float,
        amp: float,
        speaking: bool = False,
        muted: bool = False,
        state: str = "",
        v_open: float | None = None,
        v_wide: float = 0.0,
        v_level: float | None = None,
        v_seq: list | None = None,
        v_hop: float = 0.02,
    ) -> None:
        dt = max(0.001, min(0.10, float(dt)))
        self._t += dt
        t = self._t
        amp = max(0.0, min(1.0, float(amp)))
        live = speaking and not muted
        self._state = (state or "LISTENING").upper()

        # Smooth natural head sway, breathing, and cute head tilt (roll)
        speed = (1.0 if not muted else 0.55) * (1.30 if live else 1.0)
        self._sway += dt * speed
        s = self._sway
        self._breath = math.sin(t * 2.1)
        self._yaw = 0.22 * math.sin(s * 0.42) + 0.08 * math.sin(s * 0.91 + 1.2)
        self._pitch = 0.055 * math.sin(s * 0.35 + 0.7) + 0.025 * self._breath
        self._roll = 0.065 * math.sin(s * 0.28 + 0.4) + (0.04 * math.sin(t * 2.6) if live else 0.0)

        # Mouth viseme step
        if v_seq is not None:
            for lv, op, _wd in v_seq:
                self._mouth_step(v_hop, amp, live, op, lv)
        else:
            self._mouth_step(dt, amp, live, v_open, v_level)

        # Syllable nod emphasis
        self._emph += (self._mouth - self._emph) * _rate(
            dt, 0.055 if self._mouth > self._emph else 0.30
        )
        self._pitch -= self._emph * 0.032

        env = amp if live else 0.0
        self._amp_slow += (env - self._amp_slow) * _rate(
            dt, 0.16 if env > self._amp_slow else 0.36
        )

        # Cute acting & smiling triggers
        if t >= self._next_act_at and not (self._state in ("SLEEPING", "OFFLINE")):
            if random.random() < 0.45:
                self._happy_until = t + random.uniform(1.1, 2.2)
            self._next_act_at = t + random.uniform(5.0, 9.5)

        happy_tgt = 1.0 if t < self._happy_until else 0.0
        self._happy_squint += (happy_tgt - self._happy_squint) * _rate(dt, 0.12)

        # Professional working mode transition
        working = self._state in ("THINKING", "PROCESSING", "WORKING")
        work_tgt = 1.0 if working else 0.0
        self._work_blend += (work_tgt - self._work_blend) * _rate(dt, 0.18)

        # Smile baseline stays warm & friendly
        smile_tgt = 0.92 if (live or happy_tgt > 0.5) else (0.65 if working else 0.85)
        self._smile += (smile_tgt - self._smile) * _rate(dt, 0.15)

        if live:
            if t >= self._expr_at:
                self._expr_tgt = random.uniform(-0.2, 1.0)
                self._expr_at = t + 1.0 + 1.8 * random.random()
        else:
            self._expr_tgt = 0.25 if happy_tgt > 0 else 0.0
            self._expr_at = t + 0.8
        self._expr += (self._expr_tgt - self._expr) * 0.09

        asleep = self._state in ("SLEEPING", "STANDBY", "OFFLINE")
        if working:
            if t >= self._bias_at:
                self._bias_tgt = [random.uniform(-0.45, 0.45), random.uniform(-0.15, 0.25)]
                self._bias_at = t + 0.9 + 1.1 * random.random()
            brow_bias, lid_tgt = -0.15, 0.96
        elif asleep:
            self._bias_tgt = [0.0, -0.25]
            brow_bias, lid_tgt = -0.05, 0.12
        else:
            self._bias_tgt = [0.0, 0.0]
            self._bias_at = 0.0
            brow_bias = 0.15 if self._state == "LISTENING" else 0.08
            lid_tgt = 1.0

        for i in (0, 1):
            self._gaze_bias[i] += (self._bias_tgt[i] - self._gaze_bias[i]) * 0.08
        self._lids += (lid_tgt - self._lids) * 0.10
        self._brow_bias += (brow_bias - self._brow_bias) * 0.08

        brow_t = 0.55 * self._amp_slow + 0.55 * self._expr + self._brow_bias
        self._brow += (max(-0.35, min(1.15, brow_t)) - self._brow) * 0.20

        if t >= self._gaze_at:
            reach = 0.75 if live else (0.50 if working else 0.45)
            self._gaze_tgt = [
                random.uniform(-1.0, 1.0) * reach,
                random.uniform(-0.7, 0.7) * reach,
            ]
            self._gaze_at = t + (0.65 if working else 1.2) + 1.8 * random.random()

        if self._glance is not None:
            gx, gy, until = self._glance
            if t < until:
                self._gaze_tgt = [gx, gy]
            else:
                self._glance = None

        for i, b in enumerate(self._gaze_bias):
            tgt = max(-1.0, min(1.0, self._gaze_tgt[i] + b))
            self._gaze[i] += (tgt - self._gaze[i]) * 0.28

        wide_t = v_wide if (live and v_open is not None) else 0.25 * self._smile
        self._wide += (max(-1.0, min(1.0, wide_t)) - self._wide) * _rate(dt, 0.035)

        self._glow += ((0.0 if muted else amp) - self._glow) * (
            0.35 if (0.0 if muted else amp) > self._glow else 0.12
        )

        self._scan += dt * (0.65 + 1.5 * max(self._glow, self._work_blend))
        if self._scan > 1.35:
            self._scan = -1.75

        if self._blink > 0.0:
            self._blink = max(0.0, self._blink - dt * 9.0)
        elif t >= self._blink_at:
            if asleep:
                self._blink_at = t + 6.0
            else:
                self._blink = 1.0
                self._blink_at = t + random.uniform(2.6, 5.2)

    def glance(self, dx: float, dy: float, hold: float = 1.1) -> None:
        self._glance = (
            max(-1.0, min(1.0, float(dx))),
            max(-1.0, min(1.0, float(dy))),
            self._t + max(0.1, float(hold)),
        )

    # ── Vector Painting for Cute Animated Girl (Riya) ────────────────────────

    def paint(
        self,
        p: QPainter,
        cx: float,
        cy: float,
        r: float,
        primary: QColor,
        accent: QColor,
        bg: QColor | None = None,
    ) -> None:
        if bg is None:
            bg = QColor(8, 12, 22)

        p.save()
        p.setRenderHint(QPainter.RenderHint.Antialiasing, True)

        amp = self._glow
        t = self._t
        dx_head = self._yaw * r * 0.26
        dy_head = -self._pitch * r * 0.22 + self._breath * r * 0.018
        tilt_deg = math.degrees(self._roll)

        # ── 1. Soft Radiant Aura & Floating Sparkles ─────────────────────────
        ar = r * 1.90
        aura = QRadialGradient(cx, cy, ar)
        aura.setColorAt(0.00, _c(primary, 52 + 75 * amp))
        aura.setColorAt(0.45, _c(accent, 26 + 45 * amp))
        aura.setColorAt(1.00, _c(primary, 0))
        p.setPen(Qt.PenStyle.NoPen)
        p.setBrush(QBrush(aura))
        p.drawEllipse(QRectF(cx - ar, cy - ar, ar * 2, ar * 2))

        for sp in self._sparkles:
            ang = sp["angle"] + t * sp["speed"] * 0.35
            dist = r * sp["dist"] + math.sin(t * 1.8 + sp["phase"]) * r * 0.06
            sx = cx + math.cos(ang) * dist
            sy = cy + math.sin(ang) * dist * 0.88
            alpha = 90 + 110 * (0.5 + 0.5 * math.sin(t * 3.0 + sp["phase"]))
            rad = sp["size"] * (r / 140.0) * (1.0 + 0.35 * amp)
            p.setBrush(QBrush(_c(accent if int(sp["phase"] * 10) % 2 == 0 else primary, alpha)))
            p.drawEllipse(QPointF(sx, sy), rad, rad)

        # ── 2. Back Flowing Hair (behind neck & shoulders) ───────────────────
        hair_dark = _blend(bg, primary, 0.22)
        hair_mid = _blend(bg, primary, 0.42)
        hair_hi = _blend(primary, QColor(255, 255, 255), 0.35)
        sway_x = math.sin(self._sway * 1.1) * r * 0.08 + dx_head * 0.6

        back_hair = QPainterPath()
        back_hair.moveTo(cx - r * 0.78 + dx_head * 0.5, cy - r * 0.35 + dy_head)
        back_hair.cubicTo(
            cx - r * 1.08 + sway_x, cy + r * 0.35,
            cx - r * 1.02 + sway_x * 1.3, cy + r * 1.15,
            cx - r * 0.62 + sway_x, cy + r * 1.38
        )
        back_hair.lineTo(cx + r * 0.62 + sway_x, cy + r * 1.38)
        back_hair.cubicTo(
            cx + r * 1.02 + sway_x * 1.3, cy + r * 1.15,
            cx + r * 1.08 + sway_x, cy + r * 0.35,
            cx + r * 0.78 + dx_head * 0.5, cy - r * 0.35 + dy_head
        )
        back_hair.closeSubpath()

        bh_grad = QLinearGradient(cx, cy - r * 0.8, cx, cy + r * 1.4)
        bh_grad.setColorAt(0.0, hair_mid)
        bh_grad.setColorAt(1.0, hair_dark)
        p.setBrush(QBrush(bh_grad))
        p.setPen(QPen(_c(primary, 130), 1.4))
        p.drawPath(back_hair)

        # ── 3. Slender Neck & Professional Executive Blazer/Collar ───────────
        skin_top = _blend(QColor(255, 236, 228), primary, 0.14)
        skin_bot = _blend(QColor(242, 210, 202), primary, 0.24)
        skin_shadow = _blend(QColor(215, 175, 170), primary, 0.32)

        neck_w = r * 0.25
        neck_top = cy + r * 0.52 + dy_head * 0.7
        neck_bot = cy + r * 0.96
        neck_rect = QRectF(cx - neck_w + dx_head * 0.4, neck_top, neck_w * 2, neck_bot - neck_top)
        p.setBrush(QBrush(skin_shadow))
        p.setPen(Qt.PenStyle.NoPen)
        p.drawRoundedRect(neck_rect, neck_w * 0.4, neck_w * 0.4)

        # Professional Blazer & White/Cyan Shirt Collar
        suit_path = QPainterPath()
        sh_y = cy + r * 0.86 + self._breath * r * 0.012
        suit_path.moveTo(cx - r * 0.28 + dx_head * 0.3, sh_y)
        suit_path.cubicTo(
            cx - r * 0.75, sh_y + r * 0.06,
            cx - r * 0.98, cy + r * 1.25,
            cx - r * 1.02, cy + r * 1.42
        )
        suit_path.lineTo(cx + r * 1.02, cy + r * 1.42)
        suit_path.cubicTo(
            cx + r * 0.98, cy + r * 1.25,
            cx + r * 0.75, sh_y + r * 0.06,
            cx + r * 0.28 + dx_head * 0.3, sh_y
        )
        suit_path.closeSubpath()

        suit_grad = QLinearGradient(cx, sh_y, cx, cy + r * 1.42)
        suit_grad.setColorAt(0.0, _blend(bg, primary, 0.32))
        suit_grad.setColorAt(1.0, _blend(bg, primary, 0.15))
        p.setBrush(QBrush(suit_grad))
        p.setPen(QPen(_c(primary, 185), 1.6))
        p.drawPath(suit_path)

        # Crisp Inner Shirt V-Neck & Glowing Tie/Crystal Pin
        collar = QPolygonF([
            QPointF(cx - r * 0.24 + dx_head * 0.3, sh_y),
            QPointF(cx + dx_head * 0.25, cy + r * 1.22),
            QPointF(cx + r * 0.24 + dx_head * 0.3, sh_y),
        ])
        p.setBrush(QBrush(_blend(QColor(245, 250, 255), primary, 0.20)))
        p.setPen(QPen(_c(primary, 190), 1.3))
        p.drawPolygon(collar)

        # Glowing Riya AI Core Brooch at Collar Center
        brooch_pt = QPointF(cx + dx_head * 0.28, sh_y + r * 0.17)
        p.setBrush(QBrush(_c(accent, 235)))
        p.setPen(QPen(QColor(255, 255, 255, 220), 1.2))
        p.drawEllipse(brooch_pt, r * 0.065, r * 0.065)

        # ── 4. Head Transform (Cute Tilt & Motion) ───────────────────────────
        p.save()
        p.translate(cx + dx_head, cy + dy_head)
        p.rotate(tilt_deg)

        # Cute AI Headset / Hair Ribbon Ears on sides
        for side in (-1, 1):
            hx = side * r * 0.78
            hy = -r * 0.05
            p.setBrush(QBrush(_blend(bg, accent, 0.55 + 0.35 * amp)))
            p.setPen(QPen(_c(primary, 220), 1.5))
            p.drawRoundedRect(QRectF(hx - r * 0.08, hy - r * 0.16, r * 0.16, r * 0.32), r * 0.05, r * 0.05)

        # Feminine Anime Face Contour (Heart/Oval with delicate chin)
        face_path = QPainterPath()
        face_path.moveTo(0.0, -r * 0.76)
        face_path.cubicTo(r * 0.58, -r * 0.76, r * 0.74, -r * 0.32, r * 0.70, r * 0.10)
        face_path.cubicTo(r * 0.66, r * 0.42, r * 0.36, r * 0.64, 0.0, r * 0.72)
        face_path.cubicTo(-r * 0.36, r * 0.64, -r * 0.66, r * 0.42, -r * 0.70, r * 0.10)
        face_path.cubicTo(-r * 0.74, -r * 0.32, -r * 0.58, -r * 0.76, 0.0, -r * 0.76)
        face_path.closeSubpath()

        face_grad = QLinearGradient(0.0, -r * 0.75, 0.0, r * 0.72)
        face_grad.setColorAt(0.0, skin_top)
        face_grad.setColorAt(0.65, skin_bot)
        face_grad.setColorAt(1.0, skin_shadow)
        p.setBrush(QBrush(face_grad))
        p.setPen(QPen(_c(primary, 155), 1.5))
        p.drawPath(face_path)

        # ── 5. Cute Rosy Cheek Blush ─────────────────────────────────────────
        blush_alpha = 85 + 65 * self._smile + 45 * amp
        blush_col = QColor(255, 115, 150, int(min(210, blush_alpha)))
        for side in (-1, 1):
            bx = side * r * 0.42
            by = r * 0.19
            b_grad = QRadialGradient(bx, by, r * 0.17)
            b_grad.setColorAt(0.0, blush_col)
            b_grad.setColorAt(1.0, QColor(255, 115, 150, 0))
            p.setPen(Qt.PenStyle.NoPen)
            p.setBrush(QBrush(b_grad))
            p.drawEllipse(QPointF(bx, by), r * 0.17, r * 0.11)
            # Subtle anime blush slash lines
            p.setPen(QPen(QColor(255, 130, 165, int(min(140, blush_alpha * 0.7))), 1.2))
            p.drawLine(QPointF(bx - r * 0.04, by + r * 0.02), QPointF(bx - r * 0.01, by - r * 0.03))
            p.drawLine(QPointF(bx + r * 0.02, by + r * 0.02), QPointF(bx + r * 0.05, by - r * 0.03))

        # ── 6. Large Expressive Cute Girl Eyes ───────────────────────────────
        open_amt = max(0.0, min(1.0, (1.0 - self._blink) * self._lids * (1.0 - 0.85 * self._happy_squint)))
        eye_y = -r * 0.04
        eye_dx = r * 0.31
        ew = r * 0.21
        eh = r * 0.185 * max(0.08, open_amt)

        for side in (-1, 1):
            ex = side * eye_dx
            if open_amt < 0.22:
                # Cute happy curved eye-smile arc (^_^) or closed blink lash
                arc_path = QPainterPath()
                curve_dir = -1.0 if self._happy_squint > 0.4 else 0.35
                arc_path.moveTo(ex - ew, eye_y)
                arc_path.quadTo(ex, eye_y + curve_dir * r * 0.11, ex + ew, eye_y)
                p.setBrush(Qt.BrushStyle.NoBrush)
                p.setPen(QPen(_blend(QColor(30, 20, 45), primary, 0.35), 3.0, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
                p.drawPath(arc_path)
                # Outer cute lash flick
                p.drawLine(QPointF(ex + side * ew, eye_y), QPointF(ex + side * (ew + r * 0.05), eye_y - r * 0.04))
            else:
                # Sclera (white of the eye)
                eye_rect = QRectF(ex - ew, eye_y - eh, ew * 2, eh * 2)
                p.setPen(Qt.PenStyle.NoPen)
                p.setBrush(QBrush(QColor(250, 252, 255, 245)))
                p.drawRoundedRect(eye_rect, ew * 0.75, eh * 0.85)

                # Multi-layered Glowing Iris
                gx = ex + self._gaze[0] * ew * 0.28
                gy = eye_y + self._gaze[1] * eh * 0.28
                ir_r = min(ew * 0.74, eh * 0.92)

                iris_grad = QRadialGradient(gx, gy + ir_r * 0.25, ir_r * 1.1)
                iris_grad.setColorAt(0.0, _blend(accent, QColor(255, 255, 255), 0.35))
                iris_grad.setColorAt(0.55, primary)
                iris_grad.setColorAt(1.0, _blend(bg, primary, 0.35))
                p.setBrush(QBrush(iris_grad))
                p.setPen(QPen(_blend(bg, primary, 0.5), 1.2))
                p.drawEllipse(QPointF(gx, gy), ir_r, ir_r * 1.04)

                # Deep Pupil
                pup_r = ir_r * 0.44
                p.setBrush(QBrush(_blend(bg, QColor(15, 10, 30), 0.85)))
                p.setPen(Qt.PenStyle.NoPen)
                p.drawEllipse(QPointF(gx, gy), pup_r, pup_r)

                # Twin Starlight Catchlights (Big + Small Sparkle)
                p.setBrush(QBrush(QColor(255, 255, 255, 250)))
                p.drawEllipse(QPointF(gx - ir_r * 0.34, gy - ir_r * 0.34), ir_r * 0.28, ir_r * 0.28)
                p.setBrush(QBrush(QColor(255, 255, 255, 215)))
                p.drawEllipse(QPointF(gx + ir_r * 0.32, gy + ir_r * 0.30), ir_r * 0.14, ir_r * 0.14)

                # Thick Expressive Upper Eyelash + Wing Tip
                lash_path = QPainterPath()
                lash_path.moveTo(ex - ew * 1.05, eye_y - eh * 0.25)
                lash_path.quadTo(ex, eye_y - eh * 1.32, ex + ew * 1.08, eye_y - eh * 0.20)
                p.setBrush(Qt.BrushStyle.NoBrush)
                p.setPen(QPen(_blend(QColor(25, 18, 40), primary, 0.28), 3.4, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
                p.drawPath(lash_path)
                # Cute outer wing lash
                p.setPen(QPen(_blend(QColor(25, 18, 40), primary, 0.28), 2.4, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
                p.drawLine(
                    QPointF(ex + side * ew * 0.98, eye_y - eh * 0.38),
                    QPointF(ex + side * (ew * 1.24), eye_y - eh * 0.72)
                )

            # Expressive Feminine Eyebrows
            by = eye_y - r * 0.24 - self._brow * r * 0.055
            brow_path = QPainterPath()
            brow_path.moveTo(ex - side * ew * 0.85, by + r * 0.015)
            brow_path.quadTo(ex, by - r * 0.055, ex + side * ew * 0.95, by + r * 0.025)
            p.setBrush(Qt.BrushStyle.NoBrush)
            p.setPen(QPen(_blend(hair_dark, primary, 0.55), 2.3, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
            p.drawPath(brow_path)

        # ── 7. Delicate Cute Nose ────────────────────────────────────────────
        nose_y = r * 0.15
        p.setPen(QPen(_blend(skin_shadow, QColor(180, 120, 120), 0.5), 1.5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
        p.drawLine(QPointF(-r * 0.012, nose_y - r * 0.03), QPointF(0.0, nose_y + r * 0.015))
        p.drawLine(QPointF(0.0, nose_y + r * 0.015), QPointF(r * 0.018, nose_y + r * 0.008))

        # ── 8. Smiling & Lip-Synced Mouth ────────────────────────────────────
        my = r * 0.37
        mw = r * (0.21 + 0.05 * self._smile + 0.04 * self._wide)
        mh = r * 0.22 * self._mouth
        corner_lift = r * 0.048 * self._smile

        if self._mouth <= 0.03:
            # Cute Warm Upturned Smile with subtle glossy lower lip
            smile_path = QPainterPath()
            smile_path.moveTo(-mw, my - corner_lift)
            smile_path.quadTo(0.0, my + r * 0.055 * self._smile, mw, my - corner_lift)
            p.setBrush(Qt.BrushStyle.NoBrush)
            p.setPen(QPen(QColor(225, 95, 125, 235), 2.5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
            p.drawPath(smile_path)

            # Soft lower lip gloss highlight
            gloss_path = QPainterPath()
            gloss_path.moveTo(-mw * 0.45, my + r * 0.035)
            gloss_path.quadTo(0.0, my + r * 0.065, mw * 0.45, my + r * 0.035)
            p.setPen(QPen(QColor(255, 180, 200, 150), 1.6, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
            p.drawPath(gloss_path)
        else:
            # Expressive Open Talking / Happy Smiling Mouth (Viseme Driven)
            mouth_path = QPainterPath()
            mouth_path.moveTo(-mw, my - corner_lift * 0.6)
            mouth_path.quadTo(0.0, my - mh * 0.35, mw, my - corner_lift * 0.6)
            mouth_path.quadTo(0.0, my + mh * 1.45, -mw, my - corner_lift * 0.6)
            mouth_path.closeSubpath()

            # Inner mouth cavity
            p.setPen(Qt.PenStyle.NoPen)
            p.setBrush(QBrush(QColor(135, 38, 65, 240)))
            p.drawPath(mouth_path)

            # Cute pink tongue inside lower mouth
            p.save()
            p.setClipPath(mouth_path)
            p.setBrush(QBrush(QColor(245, 115, 140, 235)))
            p.drawEllipse(QPointF(0.0, my + mh * 0.58), mw * 0.68, mh * 0.65)
            # Pearly upper teeth strip
            p.setBrush(QBrush(QColor(252, 252, 255, 245)))
            p.drawRect(QRectF(-mw * 0.78, my - mh * 0.35, mw * 1.56, mh * 0.38))
            p.restore()

            # Lip outline
            p.setBrush(Qt.BrushStyle.NoBrush)
            p.setPen(QPen(QColor(225, 90, 122, 240), 2.2))
            p.drawPath(mouth_path)

        # ── 9. Forehead Bangs, Side Locks & Hair Shine Highlight ─────────────
        bangs = QPainterPath()
        bangs.moveTo(-r * 0.74, -r * 0.12)
        bangs.cubicTo(-r * 0.78, -r * 0.68, -r * 0.42, -r * 0.92, 0.0, -r * 0.92)
        bangs.cubicTo(r * 0.42, -r * 0.92, r * 0.78, -r * 0.68, r * 0.74, -r * 0.12)
        # Sculpted anime bang tips across forehead
        bangs.cubicTo(r * 0.58, -r * 0.36, r * 0.42, -r * 0.15, r * 0.26, -r * 0.22)
        bangs.cubicTo(r * 0.14, -r * 0.42, r * 0.05, -r * 0.12, -r * 0.06, -r * 0.16)
        bangs.cubicTo(-r * 0.20, -r * 0.40, -r * 0.35, -r * 0.16, -r * 0.48, -r * 0.25)
        bangs.cubicTo(-r * 0.60, -r * 0.40, -r * 0.68, -r * 0.22, -r * 0.74, -r * 0.12)
        bangs.closeSubpath()

        bang_grad = QLinearGradient(0.0, -r * 0.92, 0.0, -r * 0.10)
        bang_grad.setColorAt(0.0, hair_hi)
        bang_grad.setColorAt(0.45, hair_mid)
        bang_grad.setColorAt(1.0, hair_dark)
        p.setBrush(QBrush(bang_grad))
        p.setPen(QPen(_c(primary, 175), 1.4))
        p.drawPath(bangs)

        # Side face-framing hair locks swaying gently
        for side in (-1, 1):
            lock = QPainterPath()
            lock.moveTo(side * r * 0.68, -r * 0.28)
            lock.cubicTo(
                side * r * 0.82, r * 0.10,
                side * r * 0.76 + sway_x * 0.35, r * 0.55,
                side * r * 0.52 + sway_x * 0.45, r * 0.85
            )
            lock.cubicTo(
                side * r * 0.44 + sway_x * 0.35, r * 0.50,
                side * r * 0.56, r * 0.12,
                side * r * 0.56, -r * 0.22
            )
            lock.closeSubpath()
            p.setBrush(QBrush(hair_mid))
            p.setPen(QPen(_c(primary, 150), 1.2))
            p.drawPath(lock)

        # Anime "Angel-Ring" Hair Gloss Highlight Arc
        shine = QPainterPath()
        shine.moveTo(-r * 0.46, -r * 0.52)
        shine.quadTo(0.0, -r * 0.66, r * 0.46, -r * 0.52)
        p.setBrush(Qt.BrushStyle.NoBrush)
        p.setPen(QPen(_c(accent, 150 + 60 * amp), 3.2, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
        p.drawPath(shine)

        # ── 10. Professional Working Mode: Holographic Smart-Glasses ─────────
        if self._work_blend > 0.03:
            wb = self._work_blend
            glass_col = _c(accent, 210 * wb)
            lens_fill = _c(primary, 48 * wb)
            p.setBrush(QBrush(lens_fill))
            p.setPen(QPen(glass_col, 2.0))
            for side in (-1, 1):
                gx = side * eye_dx
                g_rect = QRectF(gx - ew * 1.18, eye_y - r * 0.16, ew * 2.36, r * 0.32)
                p.drawRoundedRect(g_rect, r * 0.06, r * 0.06)
                # Animated code/data scanlines reflected on lenses
                scan_y = g_rect.top() + ((t * 45.0) % max(1.0, g_rect.height()))
                p.setPen(QPen(_c(accent, 145 * wb), 1.1))
                p.drawLine(QPointF(g_rect.left() + 4, scan_y), QPointF(g_rect.right() - 4, scan_y))
                p.setPen(QPen(glass_col, 2.0))
            # Bridge between lenses
            p.drawLine(QPointF(-eye_dx + ew * 1.18, eye_y - r * 0.02), QPointF(eye_dx - ew * 1.18, eye_y - r * 0.02))

        p.restore()  # end head transform
        p.restore()
