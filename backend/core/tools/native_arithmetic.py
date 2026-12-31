"""Affine arithmetic on the low 32 bits of incoming registers.

Only a bounded straight line ending in a normal return can yield a formula.
Stop on unknown inputs, memory operands, branches, calls or stack operations.
"""
from dataclasses import dataclass

MAX_BYTES = 96
_MAX_STEPS = 24
_MASK = (1 << 32) - 1
_X86 = ("eax", "ecx", "edx", "ebx", "esp", "ebp", "esi", "edi")


@dataclass(frozen=True)
class _Op:
    width: int
    name: str
    dest: str = ""
    terms: tuple = ()
    constant: int = 0


def _x86(code):
    if code.startswith(b"\xf3\x0f\x1e\xfa"):
        return _Op(4, "endbr64")
    op = code[0]
    if op == 0xc3:
        return _Op(1, "ret")
    if op == 0x90:
        return _Op(1, "nop")
    if 0xb8 <= op <= 0xbf:
        return _Op(5, "mov", _X86[op - 0xb8], (), int.from_bytes(code[1:5], "little"))
    mode, field, rm = code[1] >> 6, (code[1] >> 3) & 7, code[1] & 7
    reg, other = _X86[field], _X86[rm]
    if op == 0x8d and mode != 3:
        # LEA computes an address without reading memory. The low 32 bits
        # only depend on the low 32 bits of the base and index.
        cursor, base, terms = 2, rm, []
        if rm == 4:
            sib = code[cursor]
            cursor += 1
            base, index = sib & 7, (sib >> 3) & 7
            if index != 4:
                terms.append((_X86[index], 1 << (sib >> 6)))
        if mode == 0 and base == 5:
            raise ValueError("Address-dependent LEA is unsupported")
        terms.append((_X86[base], 1))
        size = (0, 1, 4)[mode]
        disp = int.from_bytes(code[cursor:cursor + size], "little", signed=True)
        return _Op(cursor + size, "lea", reg, tuple(terms), disp)
    if mode != 3:
        raise ValueError("Outside the register arithmetic subset")
    if op in (0x89, 0x01, 0x29, 0x31):
        reg, other = other, reg
    if op in (0x89, 0x8b):
        return _Op(2, "mov", reg, ((other, 1),))
    if op in (0x01, 0x03, 0x29, 0x2b):
        add = op in (0x01, 0x03)
        return _Op(2, "add" if add else "sub", reg, ((reg, 1), (other, 1 if add else -1)))
    if op in (0x31, 0x33) and reg == other:
        return _Op(2, "xor", reg)
    if op == 0x6b:
        return _Op(3, "imul", reg, ((other, int.from_bytes(code[2:3], "little", signed=True)),))
    if op == 0x83 and field in (0, 5):
        value = int.from_bytes(code[2:3], "little", signed=True)
        return _Op(3, "add" if not field else "sub", other, ((other, 1),), value if not field else -value)
    if op == 0xc1 and field == 4:
        return _Op(3, "shl", other, ((other, 1 << (code[2] & 31)),))
    raise ValueError("Unsupported register operation")


def _arm64(code):
    word = int.from_bytes(code[:4], "little")
    if word == 0xd65f03c0:
        return _Op(4, "ret")
    if word == 0xd503201f:
        return _Op(4, "nop")
    dest, left, right = (word >> n & 31 for n in (0, 5, 16))
    add = not (word & (1 << 30))
    if dest < 31 and word & 0xbfc00000 == 0x0b000000:
        shift = word >> 10 & 63
        if shift < 32 and left < 31 and right < 31:
            return _Op(4, "add" if add else "sub", f"w{dest}",
                       ((f"w{left}", 1), (f"w{right}", (1 if add else -1) << shift)))
    if dest < 31 and left < 31 and word & 0xbf800000 == 0x11000000:
        imm = ((word >> 10) & 4095) << (12 if word & (1 << 22) else 0)
        return _Op(4, "add" if add else "sub", f"w{dest}", ((f"w{left}", 1),), imm if add else -imm)
    if dest < 31 and word & 0xffc00000 == 0x52800000:
        return _Op(4, "movz", f"w{dest}", (), (word >> 5 & 65535) << (16 if word & (1 << 21) else 0))
    if dest < 31 and right < 31 and word & 0xffe0ffe0 == 0x2a0003e0:
        return _Op(4, "mov", f"w{dest}", ((f"w{right}", 1),))
    raise ValueError("Outside the arm64 register arithmetic subset")


def _combine(op, values):
    result = {"": op.constant & _MASK}
    for name, factor in op.terms:
        if name not in values:
            raise ValueError("Operand not derived from supported incoming registers")
        for arg, coefficient in values[name].items():
            result[arg] = (result.get(arg, 0) + factor * coefficient) & _MASK
    return result


def _formula(value):
    terms = []
    for name in sorted(value, key=lambda k: (not k, k)):
        n = value[name]
        if n == 0:
            continue
        n = n if n < 1 << 31 else n - (1 << 32)
        magnitude = str(abs(n)) if not name else (name if abs(n) == 1 else f"{abs(n)} * {name}")
        sign = (" - " if n < 0 else " + ") if terms else ("-" if n < 0 else "")
        terms.append(sign + magnitude)
    return "".join(terms) or "0"


def describe_leaf(code, start, arch, fmt):
    if arch == "arm64":
        decode, result, inputs = _arm64, "w0", tuple(f"w{i}" for i in range(8))
    else:
        decode, result = _x86, "eax"
        inputs = ("ecx", "edx") if fmt == "PE" else ("edi", "esi", "edx", "ecx")
    values = {name: {name: 1} for name in inputs}
    steps, pos = [], 0
    reason = "No return within the observation limits"
    while pos < len(code) and len(steps) < _MAX_STEPS:
        try:
            op = decode(code[pos:])
            if pos + op.width > len(code):
                raise IndexError
            if op.dest:
                if op.dest == "esp":
                    raise ValueError("Stack changes are outside coverage")
                values[op.dest] = _combine(op, values)
        except IndexError:
            reason = "Truncated instruction"
            break
        except ValueError as exc:
            reason = str(exc)
            break
        steps.append({"file_offset": start + pos, "size": op.width, "instruction": op.name,
                      **({"destination": op.dest, "expression": _formula(values[op.dest])} if op.dest else {})})
        pos += op.width
        if op.name == "ret":
            if result not in values:
                reason = "No supported return value"
                break
            return {"status": "inferred", "bytes_decoded": pos, "instructions": steps,
                    "result_register": result, "pseudocode": f"return u32({_formula(values[result])});",
                    "interpretation": "Register names denote low 32 bits at entry. Arithmetic wraps modulo 2^32. "
                                      "Assumes the integer return convention. Return type and arguments are unknown."}
    return {"status": "partial" if pos else "unsupported_instruction", "bytes_decoded": pos,
            "instructions": steps, "stop_offset": start + pos, "detail": reason}
