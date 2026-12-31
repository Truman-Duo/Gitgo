"""Bounded observations from one sandboxed read of a native build artifact."""

import hashlib
import json
import struct

from backend.core.sandbox_read import ReadBoundaryError
from backend.core.sandbox_read_plan import open_planned_read
from .native_function import analyze_function
from .native_symbols import MAX_SYMBOL_NAMES, MAX_SYMBOL_NAME_BYTES, MAX_SYMBOL_SCAN, elf_symbols, macho_symbols
from .workspace_tools import _read_failure, _read_target

RECORD_KIND = "gitgo.native_inventory.v1"
ENGINE = "gitgo-native-inventory/1"
_MAX_EXPORTS = 256
_MAX_NAME = 128


def _exports(data, coff, optional_size, directories):
    optional = coff + 20
    if directories + 8 > optional + optional_size:
        raise ValueError("PE optional header omits the export directory")
    export, export_size = struct.unpack_from("<II", data, directories)
    if not export and not export_size:
        return [], 0, ""
    if not export or export_size < 40:
        raise ValueError("Invalid PE export directory")
    sections = struct.unpack_from("<H", data, coff + 2)[0]
    if sections > 96:
        raise ValueError("PE section count exceeds the supported limit")
    mappings = []
    for index in range(sections):
        start = optional + optional_size + 40 * index
        virtual_size, rva, raw_size, offset = struct.unpack_from("<IIII", data, start + 8)
        size = min(virtual_size or raw_size, raw_size)
        if size and offset and offset + size <= len(data):
            mappings.append((rva, size, offset))

    def locate(rva, width):
        matches = [(offset + rva - base, offset + size) for base, size, offset in mappings
                   if base <= rva and rva + width <= base + size]
        if len(matches) != 1:
            raise ValueError("PE export address does not select unique file-backed bytes")
        return matches[0]

    directory, _ = locate(export, 40)
    ordinal_base, function_count, name_count, _, names_rva, ordinals_rva = struct.unpack_from("<IIIIII", data, directory + 16)
    count = min(name_count, _MAX_EXPORTS)
    if not count:
        return [], name_count, ""
    names, _ = locate(names_rva, count * 4)
    ordinals, _ = locate(ordinals_rva, count * 2)
    exports = []
    for index in range(count):
        try:
            name_rva = struct.unpack_from("<I", data, names + index * 4)[0]
            ordinal = struct.unpack_from("<H", data, ordinals + index * 2)[0]
            if ordinal >= function_count:
                raise ValueError("PE export ordinal is out of range")
            offset, end = locate(name_rva, 1)
            stop = data.find(b"\0", offset, min(end, offset + _MAX_NAME + 1))
            if stop <= offset:
                raise ValueError("PE export name is empty, unterminated or exceeds the name limit")
            name = data[offset:stop].decode("ascii")
            if not name.isprintable():
                raise ValueError("PE export name contains control characters")
        except ValueError as exc:
            return exports, name_count, f"Export row {index}: {exc}"
        exports.append({"name": name, "ordinal": ordinal_base + ordinal, "file_offset": offset})
    detail = "PE named exports exceed the row limit" if name_count > count else ""
    return exports, name_count, detail


def _with_symbols(header, read, *args):
    try:
        symbols = read(*args)
    except (struct.error, ValueError) as error:
        return {**header, "status": "header_only",
                "symbols": {"coverage": "unavailable", "detail": str(error)}}
    return {**header, "status": "partial" if symbols["coverage"] == "prefix" else "observed",
            "symbols": symbols}


def _inventory(data):
    magic = data[:4]
    if data.startswith(b"MZ"):
        try:
            pe = struct.unpack_from("<I", data, 0x3C)[0]
            if pe < 64 or data[pe:pe + 4] != b"PE\0\0":
                raise ValueError("PE signature is missing")
            coff = pe + 4
            machine, _, _, _, _, size, _ = struct.unpack_from("<HHIIIHH", data, coff)
            optional = coff + 20
            variant = struct.unpack_from("<H", data, optional)[0]
            dir_base = {0x10B: 96, 0x20B: 112}.get(variant)
            if dir_base is None or not dir_base <= size or optional + size > len(data):
                raise ValueError("Unsupported or incomplete PE optional header")
        except (struct.error, ValueError) as exc:
            return {"format": "PE", "status": "invalid_header", "detail": str(exc)}
        header = {"format": "PE", "machine": machine, "bits": 32 if variant == 0x10B else 64,
                  "header_offset": pe}
        try:
            dir_count = struct.unpack_from("<I", data, optional + dir_base - 4)[0]
            exports, declared, detail = _exports(data, coff, size, optional + dir_base) if dir_count else ([], 0, "")
        except (struct.error, ValueError) as exc:
            return {**header, "status": "partial", "export_coverage": "unavailable", "detail": str(exc)}
        return {**header, "status": "partial" if detail else "observed",
                "export_coverage": ("prefix" if exports else "unavailable") if detail else "complete",
                "named_export_count": declared, "named_exports": exports,
                **({"detail": detail} if detail else {})}
    if magic == b"\x7fELF":
        if len(data) < 16 or data[4] not in (1, 2) or data[5] not in (1, 2) or data[6] != 1:
            return {"format": "ELF", "status": "invalid_header"}
        bits, minimum = (32, 52) if data[4] == 1 else (64, 64)
        if len(data) < minimum:
            return {"format": "ELF", "status": "invalid_header"}
        endian = "<" if data[5] == 1 else ">"
        machine = struct.unpack_from(endian + "H", data, 18)[0]
        header = {"format": "ELF", "header_offset": 0, "bits": bits, "machine": machine}
        return _with_symbols(header, elf_symbols, data, bits, endian)
    mach_headers = {
        b"\xfe\xed\xfa\xce": (28, "big"), b"\xce\xfa\xed\xfe": (28, "little"),
        b"\xfe\xed\xfa\xcf": (32, "big"), b"\xcf\xfa\xed\xfe": (32, "little"),
    }
    if magic in mach_headers:
        size, byteorder = mach_headers[magic]
        if len(data) < size:
            return {"format": "Mach-O", "status": "invalid_header"}
        header = {"format": "Mach-O", "header_offset": 0, "bits": 32 if size == 28 else 64,
                  "machine": int.from_bytes(data[4:8], byteorder)}
        return _with_symbols(header, macho_symbols, data, size, "<" if byteorder == "little" else ">")
    return {"format": "unrecognized", "status": "unsupported_format"}


def inspect_native(args):
    label = str(args.get("path", ""))
    try:
        workspace, path, root, relative = _read_target(args)
        label = path.relative_to(workspace).as_posix() if path.is_relative_to(workspace) else str(path)
        with open_planned_read(root, relative) as opened:
            data = opened.read_bytes()
            identity = opened.identity
            object_key = json.dumps([workspace.as_posix(), identity.platform, identity.volume, identity.file_id],
                                    separators=(",", ":")).encode("ascii")
    except FileNotFoundError:
        return _read_failure("FILE_NOT_FOUND", label)
    except IsADirectoryError:
        return _read_failure("IS_DIRECTORY", label)
    except ReadBoundaryError as exc:
        return _read_failure("READ_ERROR", label, detail=str(exc))
    except PermissionError as exc:
        return _read_failure("READ_ACCESS_DENIED", label, detail=str(exc))
    except OSError as exc:
        return _read_failure("READ_ERROR", label, detail=str(exc))
    return observe_image(data, label, hashlib.sha256(object_key).hexdigest(),
                         function=args.get("function"), expected=args.get("expected_sha256"))


def observe_image(data, label, object_digest, *, function=None, expected=None):
    inventory = _inventory(data)
    options = {"named_exports_limit": _MAX_EXPORTS, "name_bytes_limit": _MAX_NAME}
    scope = "Header and PE export inventory only. No runtime observations."
    if "symbols" in inventory:
        options = {"symbol_method": 1, "scan_limit": MAX_SYMBOL_SCAN, "name_limit": MAX_SYMBOL_NAMES,
                   "name_bytes_limit": MAX_SYMBOL_NAME_BYTES}
        scope = "Defined external names in the selected symbol table. Runtime exports and behavior are outside this observation."
    digest = hashlib.sha256(data).hexdigest()
    record = {"kind": RECORD_KIND, "engine": ENGINE,
              "target": {"path": label, "sha256": digest, "size": len(data), "object_sha256": object_digest},
              "options": options, "scope": scope, "inventory": inventory}
    matches = expected is None or digest == expected
    if expected is not None:
        record["version_check"] = {"expected_sha256": expected, "matches": matches}
    if function is not None:
        record["function"] = analyze_function(data, inventory, function, version_matches=matches)
        record["scope"] = scope + " The separate function result is static and limited to its stated scope."
    return record


def model_inventory(_args, result):
    inventory = result.get("inventory")
    if not isinstance(inventory, dict):
        return result
    preview = {key: value for key, value in inventory.items() if key != "named_exports"}
    if "named_exports" in inventory:
        preview["export_preview"] = inventory["named_exports"][:5]
    if "symbols" in preview:
        symbols = preview["symbols"]
        preview["symbols"] = {key: value for key, value in symbols.items() if key != "defined_external"}
        if "defined_external" in symbols:
            preview["symbols"]["name_preview"] = symbols["defined_external"][:5]
    if "function" in result:
        summary = {k: v for k, v in result["function"].items() if k not in ("instructions", "definition")}
        result = {**result, "function": summary}
    return {**result, "inventory": preview,
            "observation_basis": "File bytes acquired during this call. Reinspect after a possible change."}
