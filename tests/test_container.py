"""面の低解像度画像が、入っている順ではなく面番号の順に取り出されること。"""
import os
import struct
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import lookaround_mesh as lm  # noqa: E402


def container(kinds, faces):
    """画像の中身を b"face<番号>" にした MCP4。kinds は種類 5・メッシュの後、対応表の前の並び。"""
    kinds, faces = [1] * 6 + kinds, list(range(6)) + faces
    recs = [(5, bytes(224))]
    recs += [(t, b"\0" + (b"face%d" % f if t == 3 else bytes([f]) + bytes(10))) for t, f in zip(kinds, faces)]
    recs.append((0, bytes(9) + b"".join(bytes([f]) + bytes(5) for f in faces)))
    head, off = b"MCP4" + struct.pack("<HH", 0, len(recs)), 8 + 10 * len(recs)
    for t, d in recs:
        head += struct.pack("<HII", t, off, len(d))
        off += len(d)
    return head + b"".join(d for _, d in recs)


@pytest.mark.parametrize("kinds, faces, order", [
    ([2, 3] * 6, [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5], [0, 1, 2, 3, 4, 5]),
    ([2, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 3], [0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 0], [1, 2, 3, 4, 5, 0]),
    ([2, 2, 3, 2, 3, 2, 2, 3, 2, 3, 3, 3], [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 3, 0], [1, 2, 4, 5, 3, 0]),
])
def test_images_follow_face_numbers(kinds, faces, order):
    b = container(kinds, faces)
    assert lm.face_image_order(b) == order
    assert lm.face_images(b) == [b"face%d" % f for f in range(6)]


def test_mesh_only_container_has_no_images():
    b = container([], [])
    assert lm.face_images(b) == []


def test_bad_table_is_rejected():
    with pytest.raises(ValueError):
        lm.face_images(container([2, 3] * 6, [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 4]))
