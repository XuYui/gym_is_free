"""命令行入口：python solve_file.py <图片路径> <提示字（如 许文急）>，打印 JSON。"""
import json
import os
import sys

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from solve_server import Solver  # noqa: E402


def main() -> None:
    if len(sys.argv) < 3:
        print(json.dumps({'ok': False, 'reason': '用法：solve_file.py <图片> <提示字>'}, ensure_ascii=False))
        sys.exit(2)
    img = cv2.imdecode(np.fromfile(sys.argv[1], dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        print(json.dumps({'ok': False, 'reason': '图片无法解码'}, ensure_ascii=False))
        sys.exit(2)
    words = [c for c in sys.argv[2] if not c.isspace()]
    print(json.dumps(Solver().solve(img, words), ensure_ascii=False))


if __name__ == '__main__':
    main()
