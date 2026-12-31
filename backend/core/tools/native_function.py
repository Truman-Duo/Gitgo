"""A small, read-only leaf function analysis over an already acquired image.

Resolve one *named* definition. Never load the image, follow a forwarder, open
another path, infer an instruction address from a caller offset, or run a tool.
"""
import hashlib
import struct

from .native_arithmetic import describe_leaf, MAX_BYTES

ENGINE = "gitgo-integer-leaf/1"
_ARCH = {("PE", 0x8664): "x86_64", ("ELF", 62): "x86_64", ("Mach-O", 0x1000007): "x86_64",
         ("PE", 0xaa64): "arm64", ("ELF", 183): "arm64", ("Mach-O", 0x100000c): "arm64"}


def _check(ok, message):
    if not ok:
        raise ValueError(message)


def _section(data, start, size):
    _check(0 < start < start + size <= len(data), "Invalid file-backed code range")
    return start, start + size


def _pe(data, inventory, row):
    coff = inventory["header_offset"] + 4
    optional = coff + 20
    directory, length = struct.unpack_from("<II", data, optional + 112)
    size, = struct.unpack_from("<H", data, coff + 16)
    count, = struct.unpack_from("<H", data, coff + 2)
    sections = []
    for i in range(count):
        base = optional + size + i * 40
        virtual, rva, raw, offset = struct.unpack_from("<IIII", data, base + 8)
        flags, = struct.unpack_from("<I", data, base + 36)
        sections.append((rva, min(virtual or raw, raw), offset, flags))

    def resolve(address, width, code=False):
        matches = [(start, size, pos, flags) for start, size, pos, flags in sections
                   if address < start + size and start < address + width and size]
        _check(len(matches) == 1, "Missing or ambiguous PE section")
        start, span, pos, flags = matches[0]
        _check(start <= address and address + width <= start + span, "Truncated PE section")
        _check(pos >= optional + size + count * 40, "PE section overlaps the headers")
        _check(not code or flags & 0x20000000, "PE export is not in executable code")
        return _section(data, pos + address - start, span - (address - start))

    table, _ = resolve(directory, 40)
    first, total, _, addresses = struct.unpack_from("<IIII", data, table + 16)
    index = row["ordinal"] - first
    _check(0 <= index < total and addresses, "Missing PE address entry")
    slot, _ = resolve(addresses + index * 4, 4)
    address, = struct.unpack_from("<I", data, slot)
    _check(address and not directory <= address < directory + length,
           "Empty or forwarded PE export has no local implementation")
    start, end = resolve(address, 1, True)
    # PE exports do not carry function sizes. A neighbouring entry is a
    # hard upper bound, even when it is exported only by ordinal.
    _check(total <= 4096, "PE address table exceeds the function-analysis limit")
    slots, _ = resolve(addresses, total * 4)
    following = [value for (value,) in struct.iter_unpack("<I", data[slots:slots + total * 4])
                 if address < value and not directory <= value < directory + length]
    return start, min(end, start + min(following) - address) if following else end


def _elf(data, inventory, row):
    # This row came from the validated, complete 64-bit symbol table.
    _, info, _, index, value, length = struct.unpack_from("<IBBHQQ", data, row["entry_offset"])
    _check(info & 15 == 2 and 0 < index < 0xff00 and length, "Expected a defined, sized ELF function")
    file_type, = struct.unpack_from("<H", data, 16)
    _check(file_type in (1, 2, 3), "Unsupported ELF image type")
    start, = struct.unpack_from("<Q", data, 40)
    _, kind, flags, address, pos, size = struct.unpack_from("<IIQQQQ", data, start + index * 64)
    delta = value if file_type == 1 else value - address
    _check(kind == 1 and flags & 4 and 0 <= delta < delta + length <= size,
           "ELF definition is outside the selected code section")
    _section(data, pos, size)
    return _section(data, pos + delta, length)


def _mach(data, inventory, row):
    _, flags, index, _, value = struct.unpack_from("<IBBHQ", data, row["entry_offset"])
    following = []
    for symbol in inventory["symbols"]["defined_external"]:
        _, _, section, _, address = struct.unpack_from("<IBBHQ", data, symbol["entry_offset"])
        if section == index and address > value:
            following.append(address)
    _check(flags & 14 == 14 and index, "Expected a Mach-O section definition")
    count, = struct.unpack_from("<I", data, 16)
    cursor = 32
    for _ in range(count):
        command, size = struct.unpack_from("<II", data, cursor)
        if command == 0x19:
            _check(size >= 72, "Truncated Mach-O segment")
            protection, nsects = struct.unpack_from("<II", data, cursor + 60)
            _check(size == 72 + 80 * nsects, "Invalid Mach-O section count")
            if index <= nsects:
                base = cursor + 72 + 80 * (index - 1)
                address, length, pos = struct.unpack_from("<QQI", data, base + 32)
                attrs, = struct.unpack_from("<I", data, base + 64)
                delta = value - address
                _check(protection & 4 and attrs & 0x80000400 and attrs & 0xff == 0 and 0 <= delta < length,
                       "Mach-O definition is outside a file-backed instruction section")
                _section(data, pos, length)
                _section(data, pos, length)
                span = min(length - delta, min(following) - value) if following else length - delta
                return _section(data, pos + delta, span)
            index -= nsects
        cursor += size
    raise ValueError("Missing Mach-O code section")


def analyze_function(data, inventory, name, *, version_matches):
    base = {"engine": ENGINE, "symbol": name, "byte_limit": MAX_BYTES,
            "scope": "One named entry, straight-line 32-bit integer arithmetic. Static inference only. "
                     "No execution, recovered source types or behavioral verification."}
    if not version_matches:
        return {**base, "status": "version_changed"}
    fmt = inventory["format"]
    if inventory["status"] in {"unsupported_format", "invalid_header"}:
        return {**base, "status": inventory["status"]}
    arch = _ARCH.get((fmt, inventory["machine"]))
    if (not arch or inventory["bits"] != 64 or (fmt == "ELF" and data[5] != 1)
            or (fmt == "Mach-O" and data[:4] != b"\xcf\xfa\xed\xfe")):
        return {**base, "status": "engine_unavailable",
                "detail": "The leaf analyzer supports little-endian x86-64 and arm64 images only."}
    base["architecture"] = arch
    symbols = inventory.get("symbols", {})
    coverage = inventory.get("export_coverage", symbols.get("coverage"))
    rows = inventory.get("named_exports", symbols.get("defined_external", []))
    if coverage != "complete":
        return {**base, "status": "incomplete_table"}
    selected = [row for row in rows if row["name"] == name]
    if len(selected) != 1:
        return {**base, "status": "ambiguous_symbol" if selected else "name_not_observed"}
    row = selected[0]
    base["definition"] = row
    try:
        start, end = {"PE": _pe, "ELF": _elf, "Mach-O": _mach}[fmt](data, inventory, row)
        _check(arch != "arm64" or start % 4 == 0, "Unaligned arm64 entry")
    except (ValueError, struct.error) as exc:
        return {**base, "status": "location_unavailable", "detail": str(exc)}
    code = data[start:min(end, start + MAX_BYTES)]
    decoded = describe_leaf(code, start, arch, fmt)
    observed = decoded["bytes_decoded"]
    return {**base, "file_offset": start,
            "extent": "declared_symbol" if fmt == "ELF" else "entry_only_no_declared_size",
            "observed_sha256": hashlib.sha256(code[:observed]).hexdigest(),
            **decoded}
