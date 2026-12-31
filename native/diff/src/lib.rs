//! Pure line matching. The host assigns equal IDs to equal lines and owns
//! formatting, text, file access and storage. No shared state or I/O.
use std::{panic::catch_unwind, slice};

const MAX_LINES: usize = 131_072;
type Block = (usize, usize, usize);

fn blocks(a: &[u32], b: &[u32]) -> Vec<Block> {
    // Match SequenceMatcher(None, a, b) including popularity in *b* only.
    let mut positions = vec![Vec::new(); a.len() + b.len()];
    for (j, &id) in b.iter().enumerate() {
        positions[id as usize].push(j);
    }
    if b.len() >= 200 {
        for js in &mut positions {
            if js.len() > b.len() / 100 + 1 {
                js.clear();
            }
        }
    }
    let mut stack = vec![(0, a.len(), 0, b.len())];
    let mut matches = Vec::new();
    let mut dp = vec![(0_u64, 0_usize); b.len() + 1];
    let mut stamp = 0_u64;
    while let Some((lo, hi, left, right)) = stack.pop() {
        let (mut x, mut y, mut size) = (lo, left, 0);
        stamp += 1;
        for (i, &id) in a.iter().enumerate().take(hi).skip(lo) {
            stamp += 1;
            let js = &positions[id as usize];
            // Descend within one row so dp[j] still belongs to the prior
            // row. Break ties by earliest a, then earliest b.
            for &j in js[..js.partition_point(|&j| j < right)].iter().rev() {
                if j < left {
                    break;
                }
                let n = if j > left && dp[j].0 == stamp - 1 {
                    dp[j].1 + 1
                } else {
                    1
                };
                dp[j + 1] = (stamp, n);
                if n > size || (n == size && i + 1 - n == x && j + 1 - n < y) {
                    (x, y, size) = (i + 1 - n, j + 1 - n, n);
                }
            }
        }
        // Popular lines may extend a block, even the empty block at the left edge.
        while x > lo && y > left && a[x - 1] == b[y - 1] {
            x -= 1;
            y -= 1;
            size += 1;
        }
        while x + size < hi && y + size < right && a[x + size] == b[y + size] {
            size += 1;
        }
        if size != 0 {
            matches.push((x, y, size));
            if x > lo && y > left {
                stack.push((lo, x, left, y));
            }
            if x + size < hi && y + size < right {
                stack.push((x + size, hi, y + size, right));
            }
        }
    }
    matches.sort_unstable();
    let mut merged: Vec<Block> = Vec::new();
    for (x, y, size) in matches {
        if let Some(last) = merged.last_mut()
            && (last.0 + last.2, last.1 + last.2) == (x, y)
        {
            last.2 += size;
            continue;
        }
        merged.push((x, y, size));
    }
    merged.push((a.len(), b.len(), 0));
    merged
}

/// Returns the number of triples (including the sentinel), or zero on failure.
/// Each ID is less than m+n. Capacity is in u32 words, not bytes.
///
/// # Safety
/// The caller owns aligned, non-overlapping live buffers of the stated
/// lengths. Inputs stay immutable and output is exclusive until return.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gitgo_diff_blocks_v1(
    a: *const u32,
    m: usize,
    b: *const u32,
    n: usize,
    output: *mut u32,
    capacity: usize,
) -> usize {
    if m > MAX_LINES
        || n > MAX_LINES
        || capacity > (MAX_LINES + 1) * 3
        || a.is_null()
        || b.is_null()
        || output.is_null()
        || !a.is_aligned()
        || !b.is_aligned()
        || !output.is_aligned()
    {
        return 0;
    }
    catch_unwind(|| {
        let (a, b) = unsafe { (slice::from_raw_parts(a, m), slice::from_raw_parts(b, n)) };
        if a.iter().chain(b).any(|&id| id as usize >= m + n) {
            return 0;
        }
        let result = blocks(a, b);
        let words = result.len() * 3;
        if words > capacity {
            return 0;
        }
        let dst = unsafe { slice::from_raw_parts_mut(output, words) };
        for (triple, &(i, j, k)) in dst.chunks_exact_mut(3).zip(&result) {
            triple.copy_from_slice(&[i as u32, j as u32, k as u32]);
        }
        result.len()
    })
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leftmost_then_earliest_and_sentinel() {
        assert_eq!(
            blocks(&[0, 1, 2], &[1, 2, 0, 1, 2]),
            vec![(0, 2, 3), (3, 5, 0)]
        );
        assert_eq!(
            blocks(&[0, 1], &[1, 0, 1, 0, 1]),
            vec![(0, 1, 2), (2, 5, 0)]
        );
        assert_eq!(blocks(&[1, 0], &[0, 1]), vec![(0, 1, 1), (2, 2, 0)]);
        assert_eq!(blocks(&[], &[0]), vec![(0, 1, 0)]);
    }

    #[test]
    fn popular_lines_extend_but_cannot_seed() {
        assert_eq!(blocks(&[1, 0, 0], &[0; 200]), vec![(3, 200, 0)]);
        assert_eq!(blocks(&[1, 0, 0], &[0; 199]), vec![(1, 0, 2), (3, 199, 0)]);
        assert_eq!(
            blocks(&[0; 201], &[0; 200]),
            vec![(0, 0, 200), (201, 200, 0)]
        );
    }

    #[test]
    fn invalid_calls_do_not_write() {
        let mut out = [99; 6];
        let a = [0];
        let b = [0];
        unsafe {
            assert_eq!(
                gitgo_diff_blocks_v1(a.as_ptr(), 1, b.as_ptr(), 1, out.as_mut_ptr(), 3),
                0
            );
            assert_eq!(
                gitgo_diff_blocks_v1([2].as_ptr(), 1, b.as_ptr(), 1, out.as_mut_ptr(), 6),
                0
            );
            assert_eq!(
                gitgo_diff_blocks_v1(std::ptr::null(), 1, b.as_ptr(), 1, out.as_mut_ptr(), 6),
                0
            );
            assert_eq!(
                gitgo_diff_blocks_v1(
                    a.as_ptr(),
                    MAX_LINES + 1,
                    b.as_ptr(),
                    1,
                    out.as_mut_ptr(),
                    6
                ),
                0
            );
        }
        assert_eq!(out, [99; 6]);
        let n = unsafe { gitgo_diff_blocks_v1(a.as_ptr(), 1, b.as_ptr(), 1, out.as_mut_ptr(), 6) };
        assert_eq!((n, out), (2, [0, 0, 1, 1, 1, 0]));
    }
}
