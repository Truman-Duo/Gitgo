"""Bounded symbol-table observations for ELF and thin Mach-O."""

import struct


MAX_SYMBOL_SCAN = 4096
MAX_SYMBOL_NAMES = 256
MAX_SYMBOL_NAME_BYTES = 128
_MAX_TABLE_DESCRIPTORS = 1024


def _read_table(data, table, name, strings, decode):
    start, count, stride = table
    string_start, string_size = strings
    if (not start or start + count * stride > len(data) or
            not string_start or string_start + string_size > len(data)):
        raise ValueError("Symbol or string table is outside the file")
    symbols = []
    rows_scanned = 0
    detail = ""
    for index in range(min(count, MAX_SYMBOL_SCAN)):
        row = start + index * stride
        try:
            name_index = decode(row)
            if name_index is not None:
                if len(symbols) == MAX_SYMBOL_NAMES:
                    detail = "Symbol names exceed the observation limit"
                    break
                if not 0 < name_index < string_size:
                    raise ValueError("Symbol name is outside the string table")
                offset = string_start + name_index
                end = min(string_start + string_size, offset + MAX_SYMBOL_NAME_BYTES + 1)
                stop = data.find(b"\0", offset, end)
                if stop <= offset:
                    raise ValueError("Symbol name is empty, unterminated or exceeds the byte limit")
                symbol = data[offset:stop].decode("utf-8")
                if not symbol.isprintable():
                    raise ValueError("Symbol name contains nonprintable characters")
                symbols.append({"name": symbol, "entry_offset": row, "name_offset": offset})
        except ValueError as error:
            detail = f"Symbol table entry {index}: {error}"
            break
        rows_scanned += 1
    if not detail and rows_scanned < count:
        detail = "Symbol table exceeds the scan limit"
    return {"table": name, "coverage": "prefix" if detail else "complete",
            "declared_rows": count, "scanned_rows": rows_scanned, "defined_external": symbols,
            **({"detail": detail} if detail else {})}


def elf_symbols(data, bits, endian):
    section = struct.Struct(endian + ("IIQQQQIIQQ" if bits == 64 else "IIIIIIIIII"))
    start = struct.unpack_from(endian + ("Q" if bits == 64 else "I"), data, 40 if bits == 64 else 32)[0]
    stride, count = struct.unpack_from(endian + "HH", data, 58 if bits == 64 else 46)
    if start == 0 and count == 0:
        raise ValueError("ELF has no section table")
    if start < (64 if bits == 64 else 52) or stride != section.size or start + stride > len(data):
        raise ValueError("Invalid ELF section table")
    if not count:
        count = section.unpack_from(data, start)[5]
    if not 0 < count <= _MAX_TABLE_DESCRIPTORS or start + count * stride > len(data):
        raise ValueError("ELF section table is incomplete or exceeds the observation limit")
    sections = list(section.iter_unpack(data[start:start + count * stride]))
    candidates = [row for row in sections if row[1] == 11] or [row for row in sections if row[1] == 2]
    if len(candidates) != 1:
        raise ValueError("A unique ELF dynamic or static symbol table was not found")
    layout = struct.Struct(endian + ("IBBHQQ" if bits == 64 else "IIIBBH"))
    _, kind, _, _, offset, size, link, _, _, entry_size = candidates[0]
    if entry_size != layout.size or size % entry_size or link >= count or sections[link][1] != 3:
        raise ValueError("Invalid ELF symbol entry size or string-table link")
    if offset < (64 if bits == 64 else 52):
        raise ValueError("ELF symbol table overlaps the file header")
    strings = sections[link][4:6]

    def decode(row):
        fields = layout.unpack_from(data, row)
        info, visibility, index = fields[1:4] if bits == 64 else fields[3:6]
        if (info >> 4) not in (1, 2) or (visibility & 3) not in (0, 3) or index in (0, 0xfff2):
            return None
        if index >= count and index != 0xfff1:
            raise ValueError("Symbol has an unsupported or invalid section index")
        return fields[0]

    return _read_table(data, (offset, size // entry_size, entry_size),
                       "elf.dynsym" if kind == 11 else "elf.symtab", strings, decode)


def macho_symbols(data, header_size, endian):
    count, size = struct.unpack_from(endian + "II", data, 16)
    end = header_size + size
    if count > _MAX_TABLE_DESCRIPTORS or end > len(data):
        raise ValueError("Mach-O load commands are incomplete or exceed the observation limit")
    offset = header_size
    table = None
    for _ in range(count):
        if offset + 8 > end:
            raise ValueError("Truncated Mach-O load command")
        command, stride = struct.unpack_from(endian + "II", data, offset)
        if stride < 8 or stride % 4 or offset + stride > end:
            raise ValueError("Invalid Mach-O load-command size")
        if command == 2:
            if table is not None or stride != 24:
                raise ValueError("Invalid or duplicate Mach-O symbol-table command")
            table = struct.unpack_from(endian + "IIII", data, offset + 8)
        offset += stride
    if offset != end or table is None:
        raise ValueError("A complete Mach-O load-command table with LC_SYMTAB was not found")
    start, count, string_start, string_size = table
    if start < end:
        raise ValueError("Mach-O symbol table overlaps the load commands")
    entry_size = 16 if header_size == 32 else 12

    def decode(row):
        name_index, flags, section = struct.unpack_from(endian + "IBB", data, row)
        symbol_type = flags & 0x0e
        # Exclude debug, private, undefined, and indirect entries. Keep
        # public section and absolute definitions in the nlist table.
        if (flags & 0xf1) != 1 or symbol_type not in (0x02, 0x0e):
            return None
        if bool(section) != (symbol_type == 0x0e):
            raise ValueError("Symbol has an invalid Mach-O section number")
        return name_index

    return _read_table(data, (start, count, entry_size), "macho.symtab",
                       (string_start, string_size), decode)
