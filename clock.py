#!/usr/bin/env python3
"""终端时钟：本地时间 / 任意时区 / 大字号显示。

除 Windows 上的 IANA 时区数据（pip install tzdata）外，仅使用标准库。
"""

from __future__ import annotations

import argparse
import shutil
import sys
import time
import unicodedata
from datetime import datetime

WEEKDAYS_ZH = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
WEEKDAYS_EN = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]

FONT = {
    "0": ["████", "█  █", "█  █", "█  █", "████"],
    "1": [" ██ ", "  █ ", "  █ ", "  █ ", " ███"],
    "2": ["████", "   █", "████", "█   ", "████"],
    "3": ["████", "   █", "████", "   █", "████"],
    "4": ["█  █", "█  █", "████", "   █", "   █"],
    "5": ["████", "█   ", "████", "   █", "████"],
    "6": ["████", "█   ", "████", "█  █", "████"],
    "7": ["████", "   █", "  █ ", "  █ ", "  █ "],
    "8": ["████", "█  █", "████", "█  █", "████"],
    "9": ["████", "█  █", "████", "   █", "████"],
    ":": ["   ", " █ ", "   ", " █ ", "   "],
    "A": [" ██ ", "█  █", "████", "█  █", "█  █"],
    "M": ["█  █", "████", "█  █", "█  █", "█  █"],
    "P": ["████", "█  █", "████", "█   ", "█   "],
    " ": ["    ", "    ", "    ", "    ", "    "],
}


def display_width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


def layout_width(text: str) -> int:
    """保守宽度：█ 在东亚宽字符终端里可能占 2 列，按最坏情况计算。"""
    total = 0
    for ch in text:
        if ch == "█" or unicodedata.east_asian_width(ch) in "WF":
            total += 2
        else:
            total += 1
    return total


def can_encode(text: str) -> bool:
    encoding = sys.stdout.encoding or "utf-8"
    try:
        text.encode(encoding)
        return True
    except (UnicodeEncodeError, LookupError):
        return False


def enable_windows_ansi() -> None:
    if sys.platform != "win32":
        return
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.GetStdHandle(-11)
        mode = ctypes.c_uint32()
        if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            kernel32.SetConsoleMode(handle, mode.value | 0x0004)
    except Exception:
        pass


def resolve_tz(name: str | None):
    if not name:
        return None
    try:
        from zoneinfo import ZoneInfo
    except ImportError:
        sys.exit("需要 Python 3.9+ 才能使用 --tz，或直接使用本地时间。")
    try:
        return ZoneInfo(name)
    except Exception:
        hint = "\nWindows 上缺少 IANA 时区数据库，可执行: pip install tzdata" if sys.platform == "win32" else ""
        sys.exit(f"未知时区: {name}{hint}")


def time_text(now: datetime, use_12h: bool, show_seconds: bool) -> str:
    if use_12h:
        hour = now.hour % 12 or 12
        body = f"{hour:02d}:{now.minute:02d}"
        if show_seconds:
            body += f":{now.second:02d}"
        return f"{body} {'AM' if now.hour < 12 else 'PM'}"
    return now.strftime("%H:%M:%S" if show_seconds else "%H:%M")


def big_rows(text: str, ascii_only: bool) -> tuple[list[str], list[str]]:
    """返回 (大字点阵行, 缺少字形的字符列表)。"""
    missing = [ch for ch in text if ch not in FONT]
    glyphs = [FONT.get(ch, FONT[" "]) for ch in text]
    rows = [" ".join(glyph[row] for glyph in glyphs) for row in range(5)]
    if ascii_only:
        rows = [row.replace("█", "#") for row in rows]
    return rows, missing


def date_line(now: datetime, tz_label: str | None) -> str:
    weekday = WEEKDAYS_ZH[now.weekday()]
    if not can_encode(weekday):
        weekday = WEEKDAYS_EN[now.weekday()]

    line = f"{now.year}-{now.month:02d}-{now.day:02d}  {weekday}"
    if tz_label:
        sep = "  ·  " if can_encode("·") else "  -  "
        line += f"{sep}{tz_label}"
    if not can_encode(line):
        line = line.encode("ascii", "replace").decode("ascii")
    return line


def build_frame(now: datetime, opts, tz_label: str | None, width: int) -> list[str]:
    stamp = time_text(now, opts.use_12h, not opts.no_seconds)
    lines: list[str] = []

    if opts.big:
        big, missing = big_rows(stamp, ascii_only=not can_encode("█"))
        widest = max(layout_width(row) for row in big)
        # 右侧至少留 1 列，避免 █ 被当成 2 列时触发自动换行
        if widest + 1 <= width:
            lines.extend(big)
            if missing:
                # 有字符没有字形时，用普通字号补一行，不静默丢信息
                lines.append("")
                lines.append(stamp)
        else:
            lines.append(stamp)
    else:
        lines.append(stamp)

    if not opts.no_date:
        lines.append("")
        lines.append(date_line(now, tz_label))
    return lines


def draw(lines: list[str], width: int) -> None:
    out = ["\033[H"]
    for line in lines:
        if not can_encode(line):
            line = line.encode("ascii", "replace").decode("ascii")
        pad = max(0, (width - display_width(line)) // 2)
        # 居中按窄宽度算，但留白不能吃掉“█ 可能占 2 列”的余量，且右侧至少留 1 列
        pad = min(pad, max(0, width - layout_width(line) - 1))
        out.append(" " * pad + line + "\033[K\n")
    out.append("\033[J")
    sys.stdout.write("".join(out))
    sys.stdout.flush()


def print_once(opts, tz) -> None:
    width = shutil.get_terminal_size((80, 24)).columns
    lines = build_frame(datetime.now(tz), opts, opts.tz, width)
    sys.stdout.write("\n".join(lines) + "\n")
    sys.stdout.flush()


def run_loop(opts, tz) -> None:
    enable_windows_ansi()
    sys.stdout.write("\033[?25l\033[2J")
    try:
        while True:
            width = shutil.get_terminal_size((80, 24)).columns
            now = datetime.now(tz)
            draw(build_frame(now, opts, opts.tz, width), width)
            time.sleep(max(0.02, 1 - now.microsecond / 1_000_000))
    except KeyboardInterrupt:
        pass
    finally:
        sys.stdout.write("\033[?25h\n")
        sys.stdout.flush()


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="clock",
        description="终端实时时钟。默认显示本地时间，按 Ctrl+C 退出。",
    )
    parser.add_argument("-z", "--tz", metavar="ZONE", help="IANA 时区，例如 Asia/Shanghai、UTC、America/New_York")
    parser.add_argument("--12h", dest="use_12h", action="store_true", help="12 小时制（默认 24 小时制）")
    parser.add_argument("--no-seconds", action="store_true", help="不显示秒")
    parser.add_argument("--no-date", action="store_true", help="不显示日期")
    parser.add_argument("--big", action="store_true", help="大字号显示（终端过窄时自动回退为普通字号）")
    parser.add_argument("--once", action="store_true", help="只打印一次后退出，适合脚本/状态栏")
    return parser.parse_args(argv)


def main() -> None:
    opts = parse_args(sys.argv[1:])
    tz = resolve_tz(opts.tz)
    if opts.once or not sys.stdout.isatty():
        print_once(opts, tz)
        return
    run_loop(opts, tz)


if __name__ == "__main__":
    main()
