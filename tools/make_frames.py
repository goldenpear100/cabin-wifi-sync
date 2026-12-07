# -*- coding: utf-8 -*-
"""生成内置测试信号（25 fps 帧序列，等价于 MJPEG 流）。

没有外部视频素材时，系统用这套测试信号跑通全流程：
  - 每 5 s 一次白闪 + 1 kHz 提示音（用来判断“音画是否对齐、终端之间是否同帧”）
  - 画面左上角有循环计数与时间码，肉眼即可比对多个终端是否同步

用法：python make_frames.py
"""
import os
import json
from PIL import Image, ImageDraw, ImageFont

BASE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(BASE, "..", "fallback")
W, H, FPS = 640, 360, 25      # 按 640x360 绘制，再缩小到 OUT_W x OUT_H 输出
PROG_SEC, INS_SEC = 24, 8
OUT_W, OUT_H = 480, 270       # 输出分辨率（手机上也够清晰，数据量约为原来的 1/3）

FONT = r"C:\Windows\Fonts\msyh.ttc"
FONTB = r"C:\Windows\Fonts\msyhbd.ttc"
MONO = r"C:\Windows\Fonts\consola.ttf"


def font(path, size):
    try:
        return ImageFont.truetype(path, size)
    except Exception:
        return ImageFont.truetype(FONT, size)


F_BIG = font(MONO, 96)
F_MONO = font(MONO, 30)
F_SMALL = font(FONT, 20)
F_SMALL_B = font(FONTB, 20)
F_TITLE = font(FONTB, 34)
F_MID = font(FONT, 26)
F_HUGE = font(MONO, 150)


def grid(d):
    for x in range(0, W, 48):
        d.line([(x, 0), (x, H)], fill=(22, 36, 62))
    for y in range(0, H, 48):
        d.line([(0, y), (W, y)], fill=(22, 36, 62))


def program_frame(i, total):
    t = i / FPS
    loop = (i // total) + 1
    img = Image.new("RGB", (W, H), (10, 17, 32))
    d = ImageDraw.Draw(img)
    grid(d)

    # 扫线
    sx = int((t % 2) / 2 * W)
    for k in range(60):
        a = int(70 * (1 - k / 60))
        d.line([(sx - k, 0), (sx - k, H)], fill=(10 + a // 3, 17 + a, 32 + a))
    d.line([(sx, 0), (sx, H)], fill=(120, 200, 255))

    # 标题
    d.text((24, 16), "SYNC TEST SIGNAL", font=F_SMALL_B, fill=(140, 180, 230))
    d.text((W - 170, 16), f"LOOP {loop:02d} · 25 fps", font=F_SMALL, fill=(100, 140, 200))

    # 时间码
    d.text((24, 90), f"{int(t // 60):02d}:{t % 60:06.3f}", font=F_BIG, fill=(235, 242, 255))
    d.text((26, 168), "节目时间轴（所有终端应完全一致）", font=F_MID, fill=(150, 180, 220))

    # 弹跳球
    bx = 80 + (t * 160) % (W - 160)
    by = 290 - abs(__import__("math").sin(t * 2.2)) * 62
    d.ellipse([bx - 17, by - 17, bx + 17, by + 17], fill=(255, 180, 84), outline=(255, 255, 255), width=3)

    # 三个参考方块
    for k, col in enumerate([(78, 161, 255), (67, 217, 163), (255, 123, 123)]):
        x = ((t * 0.35 + k / 3) % 1) * (W - 80) + 28
        d.rectangle([x, 322, x + 24, 348], fill=col)

    # 进度
    d.rectangle([24, 210, W - 24, 214], fill=(30, 45, 70))
    d.rectangle([24, 210, 24 + int((t % PROG_SEC) / PROG_SEC * (W - 48)), 214], fill=(78, 161, 255))

    # 每 5 秒白闪 6 帧（0.24 s），与提示音同步
    if i % (5 * FPS) < 6:
        d.rectangle([0, 0, W, H], fill=(255, 255, 255))

    return img


def insert_frame(i, total, offset=0):
    """安全须知插播画面；offset 让切换瞬间就能看到倒计时。"""
    remain = max(0.0, INS_SEC - i / FPS)
    img = Image.new("RGB", (W, H), (86, 18, 18))
    d = ImageDraw.Draw(img)
    for y in range(0, H, 46):
        d.line([(0, y), (W, y)], fill=(110, 26, 26))

    d.text((40, 40), "SAFETY BRIEFING", font=F_SMALL_B, fill=(255, 200, 200))
    d.text((40, 110), "安全须知插播", font=F_TITLE, fill=(255, 226, 226))
    d.text((42, 160), "强制播放 · 不可快进跳过 · 播完自动回到原进度", font=F_SMALL, fill=(255, 180, 180))

    d.text((40, 230), f"{remain:05.2f}", font=F_HUGE, fill=(255, 255, 255))
    d.text((40, 410), "秒后结束", font=F_MID, fill=(255, 200, 200))

    p = i / total
    d.rectangle([40, 470, W - 40, 480], fill=(130, 40, 40))
    d.rectangle([40, 470, 40 + int(p * (W - 80)), 480], fill=(255, 150, 150))
    d.text((W - 300, 500), "所有终端应在同一帧切入", font=F_SMALL, fill=(255, 190, 190))
    return img


def main():
    for sub in ("program", "insert"):
        p = os.path.join(OUT, sub)
        os.makedirs(p, exist_ok=True)
        for f in os.listdir(p):
            os.remove(os.path.join(p, f))

    n_p = PROG_SEC * FPS
    n_i = INS_SEC * FPS
    for i in range(n_p):
        img = program_frame(i, n_p).resize((OUT_W, OUT_H), Image.LANCZOS)
        img.save(os.path.join(OUT, "program", f"{i:04d}.jpg"), quality=52, optimize=True)
    for i in range(n_i):
        img = insert_frame(i, n_i).resize((OUT_W, OUT_H), Image.LANCZOS)
        img.save(os.path.join(OUT, "insert", f"{i:04d}.jpg"), quality=52, optimize=True)

    manifest = {
        "kind": "frames",
        "title": "内置同步测试信号",
        "program": {"fps": FPS, "count": n_p, "duration": PROG_SEC, "dir": "/fallback/program", "w": OUT_W, "h": OUT_H},
        "insert": {"fps": FPS, "count": n_i, "duration": INS_SEC, "dir": "/fallback/insert"},
        "beepEverySec": 5,
        "note": "每 5 s 白闪 + 1 kHz 提示音；用多个窗口对比时间码即可判断同步。",
    }
    with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print(f"已生成：program {n_p} 帧、insert {n_i} 帧 → {OUT}")


if __name__ == "__main__":
    main()
