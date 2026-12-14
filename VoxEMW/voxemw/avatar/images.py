"""Validation and normalization of a browser-supplied SoulX reference photo."""

import base64
import binascii
import io
from pathlib import Path

MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_ENCODED_IMAGE = 4 * ((MAX_IMAGE_BYTES + 2) // 3)


class InvalidPhoto(ValueError):
    """A user-supplied image that cannot be used as a reference photo."""


def save_reference_image(encoded: str, target: Path, *,
                         frame_size: tuple[int, int] | None = None) -> tuple[int, int, int, int]:
    from PIL import Image, ImageOps, UnidentifiedImageError

    if not encoded or len(encoded) > MAX_ENCODED_IMAGE:
        raise InvalidPhoto("请选择不超过 8 MB 的照片")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as error:
        raise InvalidPhoto("照片数据无效") from error
    if len(data) > MAX_IMAGE_BYTES:
        raise InvalidPhoto("请选择不超过 8 MB 的照片")

    try:
        with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as image:
            if image.width * image.height > 24_000_000:
                raise InvalidPhoto("照片像素过多，请缩小后再上传")
            if getattr(image, "is_animated", False):
                raise InvalidPhoto("请选择静态人物照片")
            photo = ImageOps.exif_transpose(image).convert("RGB")
    except Image.DecompressionBombError as error:
        raise InvalidPhoto("照片像素过多，请缩小后再上传") from error
    except (UnidentifiedImageError, OSError, SyntaxError, OverflowError) as error:
        raise InvalidPhoto("无法读取照片，请使用有效的 JPEG、PNG 或 WebP 文件") from error

    if frame_size is None:
        photo.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
        region = (0, 0, photo.width, photo.height)
    else:
        # SoulX 使用固定画幅。保留原图比例，输出时裁掉这里补的边缘。
        width, height = frame_size
        scale = min(width / photo.width, height / photo.height)
        photo = photo.resize((max(1, round(photo.width * scale)), max(1, round(photo.height * scale))),
                             Image.Resampling.LANCZOS)
        left, top = (width - photo.width) // 2, (height - photo.height) // 2
        region = (left, top, left + photo.width, top + photo.height)
        padded = Image.new("RGB", frame_size)
        padded.paste(photo, (left, top))
        photo = padded
    photo.save(target, "JPEG", quality=95)
    return region
