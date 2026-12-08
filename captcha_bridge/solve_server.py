"""文字点选验证码求解服务（本地 HTTP）。

流程（针对「提示字只在网页文本里、图里没有提示字」的题型）：
1. 用 Text_select_captcha 项目的 YOLO 模型（best_v3.onnx）找出图中所有字形框；
2. 对每个框做 3 倍放大 + 多角度旋转，用 ddddocr 识别并投票，得到该框最可能的汉字；
3. 把识别结果与提示词逐字匹配（同一框只能用一次），按提示词顺序输出点击坐标；
4. 任何一步不可靠（缺字、票数不足）都返回 ok=false，由调用方回落人工。

启动：python captcha_bridge/solve_server.py --port 18775
接口：GET  /health -> {"ok": true, "yolo": ..., "ocr": ...}
      POST /solve {"image": "<base64 或 data URL>", "words": ["许","文","急"]}
      -> {"ok": true, "imgW": 310, "imgH": 155,
          "points": [{"x_rel":.., "y_rel":.., "word":"许", "votes":5}],
          "candidates": [{"box":[x1,y1,x2,y2], "text":"许", "votes":5, "total":7}],
          "reason": "ok", "elapsedMs": 380}
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
VENDOR = os.path.join(HERE, 'vendor')
CONFIG_PATH = os.path.join(os.path.dirname(HERE), 'config.local.json')
if VENDOR not in sys.path:  # 本地缓存优先（仓库不带 vendor/），滑块识别也要用到它
    sys.path.insert(0, VENDOR)


def _project_dir_from_config() -> str:
    """识别项目目录只从环境变量或 config.local.json 读，源码里不写死某台机器的路径。"""
    try:
        with open(CONFIG_PATH, encoding='utf-8') as handle:
            return str(json.load(handle).get('captchaSolverDir') or '').strip()
    except (OSError, ValueError):
        return ''


PROJECT_DIR = (os.environ.get('TEXT_SELECT_CAPTCHA_DIR') or _project_dir_from_config()).strip()

YOLO_CONF = 0.30          # YOLO 置信度下限
BOX_MIN_SIDE = 26         # 字形框最短边
BOX_MAX_SIDE = 150        # 字形框最长边
UPSCALE = 3               # 识别前放大倍数
OCR_ANGLES = tuple(range(-75, 76, 15))  # 字形旋转角度扫描（站点会随机旋转，最大接近 75°）
COARSE_ANGLES = tuple(range(-36, 37, 12))  # 窄角度：大多数字形只小幅旋转，先用它，快且准
EXTRA_ANGLES = tuple(a for a in OCR_ANGLES if a not in COARSE_ANGLES)  # 认不出时才补扫的大角度
RECOGNIZE_MARGIN = 2      # 裁片四周各留的像素（贴太紧会切掉笔画，留太多会带进背景）
REFINE_VIEWS = ((2, 3), (0, 2), (0, 3), (4, 3))  # 补扫时换几组裁切留白/放大倍数，糊掉的字换一组往往就认出来了
MIN_VOTES = 2            # 同一结果至少要有几个角度认同
EARLY_EXIT_VOTES = 4      # 票数达到这个值就提前收工
VOTE_MARGIN = 1           # 与其他提示字相比至少领先几票
MAX_CANDIDATES = 14       # YOLO 缺位时最多补多少颜色候选
USE_COLOR_FALLBACK = True # YOLO 漏检时用颜色峰值补候选


def _log(msg: str) -> None:
    print(f'[{time.strftime("%H:%M:%S")}] {msg}', flush=True)


def _iou(a, b) -> float:
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    if x2 <= x1 or y2 <= y1:
        return 0.0
    inter = (x2 - x1) * (y2 - y1)
    area = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / area if area else 0.0


class Solver:
    def __init__(self) -> None:
        if not PROJECT_DIR:
            raise RuntimeError('没配识别项目目录：设置 TEXT_SELECT_CAPTCHA_DIR 环境变量，'
                               '或在仓库根目录的 config.local.json 里写 captchaSolverDir'
                               '（示例见 config.local.example.json）')
        if PROJECT_DIR not in sys.path:
            sys.path.insert(0, PROJECT_DIR)
        if VENDOR not in sys.path:
            sys.path.insert(0, VENDOR)
        from src.utils import yolo_onnx  # noqa: E402
        import ddddocr  # noqa: E402

        self.yolo = yolo_onnx.YOLO(os.path.join(PROJECT_DIR, 'model', 'best_v3.onnx'))
        self.ocr = ddddocr.DdddOcr(show_ad=False)
        _log('YOLO + ddddocr 已加载')

    # ---------- 候选框 ----------
    def yolo_boxes(self, img: np.ndarray) -> list:
        out = []
        for item in self.yolo.inference(img):
            if len(item) < 6:
                continue
            conf = float(item[4])
            if conf < YOLO_CONF:
                continue
            box = [float(v) for v in item[:4]]
            if not self._box_ok(box):
                continue
            out.append({'box': box, 'conf': conf, 'src': 'yolo'})
        out.sort(key=lambda b: -b['conf'])
        kept: list = []
        for b in out:
            if all(_iou(b['box'], k['box']) < 0.5 for k in kept):
                kept.append(b)
        return kept

    @staticmethod
    def _box_ok(box) -> bool:
        w, h = box[2] - box[0], box[3] - box[1]
        if w < BOX_MIN_SIDE or h < BOX_MIN_SIDE:
            return False
        if w > BOX_MAX_SIDE or h > BOX_MAX_SIDE:
            return False
        asp = w / h if h else 99
        return 0.4 <= asp <= 2.5

    @staticmethod
    def color_boxes(img: np.ndarray, bits: int = 5, min_px: int = 500) -> list:
        """字形是单一平涂色，按量化色峰值找候选框（用于补 YOLO 漏检）。"""
        import cv2
        shift = 8 - bits
        q = (img >> shift) << shift
        key = (q[:, :, 0].astype(np.int32) << 16) | (q[:, :, 1].astype(np.int32) << 8) | q[:, :, 2].astype(np.int32)
        uniq, counts = np.unique(key, return_counts=True)
        total = img.shape[0] * img.shape[1]
        boxes: list = []
        for idx in np.argsort(-counts):
            c = int(counts[idx])
            if c < min_px:
                break
            if c > total * 0.18:
                continue
            mask = (key == uniq[idx]).astype(np.uint8)
            mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
            n, _labels, stats, _centroids = cv2.connectedComponentsWithStats(mask, 8)
            for i in range(1, n):
                x, y, w, h, _area = [int(v) for v in stats[i]]
                box = [float(x), float(y), float(x + w), float(y + h)]
                if not Solver._box_ok(box):
                    continue
                fill = float(mask[y:y + h, x:x + w].mean())
                if fill < 0.05 or fill > 0.5:
                    continue
                boxes.append({'box': box, 'conf': 0.0, 'src': 'color'})
        boxes.sort(key=lambda b: b['box'][0])
        kept: list = []
        for b in boxes:
            if all(_iou(b['box'], k['box']) < 0.4 for k in kept):
                kept.append(b)
        return kept

    def candidates(self, img: np.ndarray) -> list:
        # YOLO 的框全部保留；颜色峰值只在 YOLO 框偏少时补位，避免挤掉真实字形
        dets = self.yolo_boxes(img)
        if USE_COLOR_FALLBACK and len(dets) < 6:
            for c in self.color_boxes(img):
                if len(dets) >= MAX_CANDIDATES:
                    break
                if all(_iou(c['box'], d['box']) < 0.4 for d in dets):
                    dets.append(c)
        dets.sort(key=lambda b: b['box'][0])
        return dets

    # ---------- 识别 ----------
    def recognize(self, img: np.ndarray, box, angles=None, margin=None, scale=None) -> dict:
        """按多个角度识别同一块裁片，返回 {文字: 票数} 的统计。"""
        import cv2
        x1, y1, x2, y2 = [int(round(v)) for v in box]
        m = RECOGNIZE_MARGIN if margin is None else margin
        sx = UPSCALE if scale is None else scale
        h, w = img.shape[:2]
        crop = img[max(0, y1 - m):min(h, y2 + m), max(0, x1 - m):min(w, x2 + m)]
        if crop.size == 0:
            return {}
        up = cv2.resize(crop, None, fx=sx, fy=sx, interpolation=cv2.INTER_CUBIC)
        votes: dict = {}
        for ang in (angles or COARSE_ANGLES):
            pad = 16
            canvas = cv2.copyMakeBorder(up, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=(255, 255, 255))
            M = cv2.getRotationMatrix2D((canvas.shape[1] / 2, canvas.shape[0] / 2), ang, 1.0)
            rot = cv2.warpAffine(canvas, M, (canvas.shape[1], canvas.shape[0]), flags=cv2.INTER_CUBIC,
                                 borderMode=cv2.BORDER_CONSTANT, borderValue=(255, 255, 255))
            try:
                text = self.ocr.classification(rot) or ''
            except Exception:
                text = ''
            if not text:
                continue
            votes[text] = votes.get(text, 0) + 1
            if votes[text] >= EARLY_EXIT_VOTES:
                break
        return votes

    # ---------- 主流程 ----------
    def solve(self, img: np.ndarray, words: list) -> dict:
        started = time.perf_counter()
        h, w = img.shape[:2]
        dets = self.candidates(img)
        if not dets:
            return {'ok': False, 'reason': '未检测到任何字形候选', 'imgW': w, 'imgH': h, 'points': [], 'candidates': []}

        def score(c):
            """票数整理：只认提示字，别的字当噪声（字形必然在提示词里，非提示字的结果是认错了）。"""
            votes = c['rawVotes']
            c['wordVotes'] = {x: int(votes.get(x, 0)) for x in words}
            best_word = max(c['wordVotes'].items(), key=lambda kv: kv[1]) if votes else (None, 0)
            c['text'] = best_word[0] if best_word[1] > 0 else ''
            c['votes'] = int(best_word[1])
            c['total'] = sum(votes.values())
            c['noise'] = sorted(((t, n) for t, n in votes.items() if t not in words), key=lambda kv: -kv[1])[:3]
            return c

        def usable(c):
            """这个候选框能否被采信为它识别出的那个提示字。"""
            if c['text'] not in words or c['votes'] < MIN_VOTES:
                return False
            others = [v for x, v in c['wordVotes'].items() if x != c['text']]
            return c['votes'] - (max(others) if others else 0) >= VOTE_MARGIN

        def resolve_some():
            return {c['text'] for c in cands if usable(c)}

        def covered():
            """提示字是否都已找到足够可信的候选（用于提前收工，省掉不必要的 OCR）。"""
            return all(any(usable(c) and c['text'] == x and c['votes'] >= EARLY_EXIT_VOTES for c in cands)
                       for x in words)

        def resolved_all():
            return all(any(usable(c) and c['text'] == x for c in cands) for x in words)

        def looks_like_text(c):
            """花苞、背景块这类假阳性框识别出来是数字/字母；认不出任何汉字就不值得再花时间补扫。"""
            return any('\u4e00' <= ch <= '\u9fff' for ch in c['rawVotes'])

        cands = []
        for d in dets:
            # 先用常见角度 + 默认裁切扫一遍：字形通常只小幅旋转，窄角度更准也更快。
            cands.append(score({'box': [round(v) for v in d['box']], 'src': d['src'],
                                'rawVotes': self.recognize(img, d['box'], COARSE_ANGLES)}))
            if covered():
                break  # 每个字都有 4 票以上，后面的框不用再看了

        # 窄角度认不全时，才对没被采信的框补扫大角度 + 换裁切/缩放（站点偶尔把字转得很歪）。
        if not resolved_all():
            for c in cands:
                if usable(c) or not looks_like_text(c):
                    continue
                for margin, scale in REFINE_VIEWS:
                    extra = self.recognize(img, c['box'], EXTRA_ANGLES, margin=margin, scale=scale)
                    for text, count in extra.items():
                        c['rawVotes'][text] = c['rawVotes'].get(text, 0) + count
                    score(c)
                    if resolved_all():
                        break
                if resolved_all():
                    break

        pool = [c for c in cands if usable(c)]

        points = []
        used: set = set()
        missing = []
        for word in words:
            pick = None
            for i, c in enumerate(pool):
                if i in used or c['text'] != word:
                    continue
                if pick is None or c['votes'] > pool[pick]['votes']:
                    pick = i
            if pick is None:
                missing.append(word)
                continue
            used.add(pick)
            b = pool[pick]['box']
            points.append({'x_rel': (b[0] + b[2]) / 2, 'y_rel': (b[1] + b[3]) / 2,
                           'word': word, 'votes': pool[pick]['votes']})
        elapsed = (time.perf_counter() - started) * 1000
        if missing:
            seen = ' '.join(f"{c['text'] or '?'}({c['votes']})" + (f"[{','.join(f'{t}{n}' for t, n in c['noise'])}]" if c['noise'] else '')
                            for c in cands)
            reason = f'未识别到提示字 {"".join(missing)}；候选识别结果：{seen}'
            _log(f'失败 {"".join(words)}：{reason} ({elapsed:.0f} ms)')
            return {'ok': False, 'reason': reason, 'imgW': w, 'imgH': h, 'points': [], 'candidates': cands}

        _log(f'识别 {"".join(words)} -> {[p["word"] + str(p["votes"]) for p in points]} ({elapsed:.0f} ms)')
        return {'ok': True, 'reason': 'ok', 'imgW': w, 'imgH': h, 'points': points,
                'candidates': cands, 'elapsedMs': round(elapsed, 1)}


def _decode_image(payload: str) -> np.ndarray:
    import cv2
    if payload.startswith('data:'):
        payload = payload.split(',', 1)[1]
    buf = np.frombuffer(base64.b64decode(payload), dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError('图片解码失败')
    return img


class Handler(BaseHTTPRequestHandler):
    solver: Solver | None = None
    slider = None

    def log_message(self, fmt, *args):  # 保持安静
        pass

    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith('/health'):
            self._send(200, {'ok': True, 'engine': 'yolo+ddddocr+no_puzzle_captcha', 'yoloConf': YOLO_CONF,
                             'minVotes': MIN_VOTES, 'slider': Handler.slider is not None,
                             'text': Handler.solver is not None, 'project': PROJECT_DIR})
        else:
            self._send(404, {'ok': False, 'reason': 'not found'})

    def do_POST(self):
        if not self.path.startswith('/solve'):
            self._send(404, {'ok': False, 'reason': 'not found'})
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            req = json.loads(self.rfile.read(length) or b'{}')
            if self.path.startswith('/solve-slider'):
                self._solve_slider(req)
                return
            words = [str(w) for w in req.get('words') or [] if str(w).strip()]
            if not words:
                self._send(400, {'ok': False, 'reason': '缺少 words'})
                return
            if self.solver is None:
                self._send(503, {'ok': False, 'reason': '文字点选识别不可用：没配识别项目目录'
                                 '（captchaSolverDir/TEXT_SELECT_CAPTCHA_DIR）或依赖没装'})
                return
            img = _decode_image(req.get('image') or '')
            result = self.solver.solve(img, words)  # type: ignore[union-attr]
            self._send(200, result)
        except Exception:
            traceback.print_exc()
            self._send(500, {'ok': False, 'reason': traceback.format_exc(limit=1)})

    def _solve_slider(self, req: dict) -> None:
        """滑块拼图：给背景图与小图，返回小图在背景图里的左上角像素坐标。"""
        if Handler.slider is None:
            self._send(503, {'ok': False, 'reason': 'no_puzzle_captcha 不可用'})
            return
        bg = req.get('background') or ''
        piece = req.get('puzzle') or ''
        if not bg or not piece:
            self._send(400, {'ok': False, 'reason': '缺少 background 或 puzzle'})
            return
        started = time.perf_counter()
        try:
            result = Handler.slider.handle_bytes(_raw_bytes(bg), _raw_bytes(piece))
            bg_img = _decode_image(bg)
        except Exception as error:
            self._send(200, {'ok': False, 'reason': f'识别失败：{error}'})
            return
        elapsed = (time.perf_counter() - started) * 1000
        h, w = bg_img.shape[:2]
        _log(f'滑块偏移 x={result.x} y={result.y} 背景={w}x{h} ({elapsed:.0f} ms)')
        self._send(200, {'ok': True, 'reason': 'ok', 'x': int(result.x), 'y': int(result.y),
                         'imgW': int(w), 'imgH': int(h), 'elapsedMs': round(elapsed, 1)})


def _raw_bytes(payload: str) -> bytes:
    if payload.startswith('data:'):
        payload = payload.split(',', 1)[1]
    return base64.b64decode(payload)


def _load_slider_solver() -> object | None:
    try:
        from no_puzzle_captcha import PuzzleCaptchaSolver
        return PuzzleCaptchaSolver()
    except Exception as error:
        _log(f'no_puzzle_captcha 不可用：{error}')
        return None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=int(os.environ.get('CAPTCHA_SOLVER_PORT', 18775)))
    ap.add_argument('--host', default='127.0.0.1')
    args = ap.parse_args()
    try:
        Handler.solver = Solver()
    except Exception as error:  # 没配外部识别目录/依赖没装：只关掉“文字点选”，滑块和人工流程照常
        Handler.solver = None
        _log(f'文字点选识别不可用：{error}')
    Handler.slider = _load_slider_solver()
    _log(f'监听 http://{args.host}:{args.port}')
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
