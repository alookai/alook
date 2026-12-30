//! RFC 9382 SPAKE2 over NIST P-256 + SHA-256 + HKDF-SHA256 + HMAC-SHA256.
//! Zero external curve crates — pure `[u64; 4]` NIST P-256 + `sha2` + `ring::hmac` + `subtle`.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::hmac;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub(crate) const OWNER_PAIR_CONFIRM_B_DOMAIN: &str = "alook-pair-confirm-b-v1\n";
pub(crate) const OWNER_PAIR_CONFIRM_A_DOMAIN: &str = "alook-pair-confirm-a-v1\n";
pub(crate) const OWNER_PAIR_SESSION_TTL_MS: u64 = 180_000;

type U256 = [u64; 4]; // little-endian limbs: [l0, l1, l2, l3]

// NIST P-256 curve constants (little-endian [u64; 4])
const P: U256 = [0xffffffffffffffff, 0x00000000ffffffff, 0x0000000000000000, 0xffffffff00000001];
const P_MINUS_2: U256 = [0xfffffffffffffffd, 0x00000000ffffffff, 0x0000000000000000, 0xffffffff00000001];
const P_PLUS_1_DIV_4: U256 = [0x0000000000000000, 0x0000000040000000, 0x4000000000000000, 0x3fffffffc0000000];
const N: U256 = [0xf3b9cac2fc632551, 0xbce6faada7179e84, 0xffffffffffffffff, 0xffffffff00000000];
const N_MINUS_1: U256 = [0xf3b9cac2fc632550, 0xbce6faada7179e84, 0xffffffffffffffff, 0xffffffff00000000];
const B_COEFF: U256 = [0x3bce3c3e27d2604b, 0x651d06b0cc53b0f6, 0xb3ebbd55769886bc, 0x5ac635d8aa3a93e7];
const GX: U256 = [0xf4a13945d898c296, 0x77037d812deb33a0, 0xf8bce6e563a440f2, 0x6b17d1f2e12c4247];
const GY: U256 = [0xcbb6406837bf51f5, 0x2bce33576b315ece, 0x8ee7eb4a7c0f9e16, 0x4fe342e2fe1a7f9b];
// RFC 9382 Section 4 M (compressed 02886e2f...) & N (compressed 03d8bbd6...)
const M_X_BE: [u8; 32] = [
    0x88, 0x6e, 0x2f, 0x97, 0xac, 0xe4, 0x6e, 0x55, 0xba, 0x9d, 0xd7, 0x24, 0x25, 0x79, 0xf2, 0x99,
    0x3b, 0x64, 0xe1, 0x6e, 0xf3, 0xdc, 0xab, 0x95, 0xaf, 0xd4, 0x97, 0x33, 0x3d, 0x8f, 0xa1, 0x2f,
];
const N_X_BE: [u8; 32] = [
    0xd8, 0xbb, 0xd6, 0xc6, 0x39, 0xc6, 0x29, 0x37, 0xb0, 0x4d, 0x99, 0x7f, 0x38, 0xc3, 0x77, 0x07,
    0x19, 0xc6, 0x29, 0xd7, 0x01, 0x4d, 0x49, 0xa2, 0x4b, 0x4f, 0x98, 0xba, 0xa1, 0x29, 0x2b, 0x49,
];

const ZERO: U256 = [0, 0, 0, 0];
const ONE: U256 = [1, 0, 0, 0];

fn is_zero(a: &U256) -> bool {
    (a[0] | a[1] | a[2] | a[3]) == 0
}

fn ge(a: &U256, b: &U256) -> bool {
    for i in (0..4).rev() {
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}

fn add_raw(a: &U256, b: &U256) -> (U256, bool) {
    let mut out = [0u64; 4];
    let mut carry = 0u128;
    for i in 0..4 {
        let sum = (a[i] as u128) + (b[i] as u128) + carry;
        out[i] = sum as u64;
        carry = sum >> 64;
    }
    (out, carry != 0)
}

fn sub_raw(a: &U256, b: &U256) -> (U256, bool) {
    let mut out = [0u64; 4];
    let mut borrow = 0u128;
    for i in 0..4 {
        let ai = a[i] as u128;
        let bi = (b[i] as u128) + borrow;
        if ai >= bi {
            out[i] = (ai - bi) as u64;
            borrow = 0;
        } else {
            out[i] = ((1u128 << 64) + ai - bi) as u64;
            borrow = 1;
        }
    }
    (out, borrow != 0)
}

fn add_mod(a: &U256, b: &U256, m: &U256) -> U256 {
    let (sum, carry) = add_raw(a, b);
    if carry || ge(&sum, m) { sub_raw(&sum, m).0 } else { sum }
}

fn sub_mod(a: &U256, b: &U256, m: &U256) -> U256 {
    let (diff, borrow) = sub_raw(a, b);
    if borrow { add_raw(&diff, m).0 } else { diff }
}

fn bit_at(a: &U256, bit: usize) -> bool {
    ((a[bit / 64] >> (bit % 64)) & 1) == 1
}

fn mul_mod(a: &U256, b: &U256, m: &U256) -> U256 {
    let mut acc = ZERO;
    for bit in (0..256).rev() {
        acc = add_mod(&acc, &acc, m);
        if bit_at(a, bit) {
            acc = add_mod(&acc, b, m);
        }
    }
    acc
}

fn pow_mod(base: &U256, exp: &U256, m: &U256) -> U256 {
    let mut res = ONE;
    let mut b = *base;
    for bit in 0..256 {
        if bit_at(exp, bit) {
            res = mul_mod(&res, &b, m);
        }
        b = mul_mod(&b, &b, m);
    }
    res
}

fn inv_p(a: &U256) -> U256 {
    pow_mod(a, &P_MINUS_2, &P)
}

fn from_be_bytes_exact(bytes: &[u8]) -> U256 {
    let mut out = ZERO;
    for i in 0..4 {
        let off = (3 - i) * 8;
        out[i] = u64::from_be_bytes(bytes[off..off + 8].try_into().expect("8 bytes"));
    }
    out
}

fn to_be_bytes(a: &U256) -> [u8; 32] {
    let mut out = [0u8; 32];
    for i in 0..4 {
        let off = (3 - i) * 8;
        out[off..off + 8].copy_from_slice(&a[i].to_be_bytes());
    }
    out
}

fn reduce_be_bytes_mod(bytes: &[u8], m: &U256) -> U256 {
    let mut acc = ZERO;
    for &byte in bytes {
        for bit in (0..8).rev() {
            acc = add_mod(&acc, &acc, m);
            if ((byte >> bit) & 1) == 1 {
                acc = add_mod(&acc, &ONE, m);
            }
        }
    }
    acc
}

#[derive(Clone, Copy)]
struct JacPoint {
    x: U256,
    y: U256,
    z: U256,
}

const JAC_INF: JacPoint = JacPoint { x: ZERO, y: ONE, z: ZERO };

fn affine_to_jac(x: U256, y: U256) -> JacPoint {
    JacPoint { x, y, z: ONE }
}

fn jac_neg(p: JacPoint) -> JacPoint {
    if is_zero(&p.z) { JAC_INF } else { JacPoint { x: p.x, y: sub_mod(&ZERO, &p.y, &P), z: p.z } }
}

fn jac_double(p: JacPoint) -> JacPoint {
    if is_zero(&p.z) || is_zero(&p.y) { return JAC_INF; }
    let delta = mul_mod(&p.z, &p.z, &P);
    let gamma = mul_mod(&p.y, &p.y, &P);
    let beta = mul_mod(&p.x, &gamma, &P);
    let x_sub = sub_mod(&p.x, &delta, &P);
    let x_add = add_mod(&p.x, &delta, &P);
    let prod = mul_mod(&x_sub, &x_add, &P);
    let alpha = add_mod(&add_mod(&prod, &prod, &P), &prod, &P); // 3 * (X - Z^2) * (X + Z^2)
    let beta2 = add_mod(&beta, &beta, &P);
    let beta4 = add_mod(&beta2, &beta2, &P);
    let beta8 = add_mod(&beta4, &beta4, &P);
    let x3 = sub_mod(&mul_mod(&alpha, &alpha, &P), &beta8, &P);
    let yz = add_mod(&p.y, &p.z, &P);
    let z3 = sub_mod(&sub_mod(&mul_mod(&yz, &yz, &P), &gamma, &P), &delta, &P);
    let gg = mul_mod(&gamma, &gamma, &P);
    let gg2 = add_mod(&gg, &gg, &P);
    let gg4 = add_mod(&gg2, &gg2, &P);
    let gg8 = add_mod(&gg4, &gg4, &P);
    let y3 = sub_mod(&mul_mod(&alpha, &sub_mod(&beta4, &x3, &P), &P), &gg8, &P);
    JacPoint { x: x3, y: y3, z: z3 }
}

fn jac_add(p1: JacPoint, p2: JacPoint) -> JacPoint {
    if is_zero(&p1.z) { return p2; }
    if is_zero(&p2.z) { return p1; }
    let z1z1 = mul_mod(&p1.z, &p1.z, &P);
    let z2z2 = mul_mod(&p2.z, &p2.z, &P);
    let u1 = mul_mod(&p1.x, &z2z2, &P);
    let u2 = mul_mod(&p2.x, &z1z1, &P);
    let s1 = mul_mod(&p1.y, &mul_mod(&p2.z, &z2z2, &P), &P);
    let s2 = mul_mod(&p2.y, &mul_mod(&p1.z, &z1z1, &P), &P);
    if u1 == u2 {
        return if s1 == s2 { jac_double(p1) } else { JAC_INF };
    }
    let h = sub_mod(&u2, &u1, &P);
    let r = sub_mod(&s2, &s1, &P);
    let hh = mul_mod(&h, &h, &P);
    let hhh = mul_mod(&h, &hh, &P);
    let v = mul_mod(&u1, &hh, &P);
    let v2 = add_mod(&v, &v, &P);
    let x3 = sub_mod(&sub_mod(&mul_mod(&r, &r, &P), &hhh, &P), &v2, &P);
    let y3 = sub_mod(&mul_mod(&r, &sub_mod(&v, &x3, &P), &P), &mul_mod(&s1, &hhh, &P), &P);
    let z3 = mul_mod(&h, &mul_mod(&p1.z, &p2.z, &P), &P);
    JacPoint { x: x3, y: y3, z: z3 }
}

fn jac_mul(k: &U256, pt: JacPoint) -> JacPoint {
    let mut r0 = JAC_INF;
    let mut r1 = pt;
    for bit in (0..256).rev() {
        if !bit_at(k, bit) {
            r1 = jac_add(r0, r1);
            r0 = jac_double(r0);
        } else {
            r0 = jac_add(r0, r1);
            r1 = jac_double(r1);
        }
    }
    r0
}

fn jac_to_uncompressed(pt: JacPoint) -> Result<[u8; 65], String> {
    if is_zero(&pt.z) { return Err("SPAKE2 point at infinity".into()); }
    let z_inv = inv_p(&pt.z);
    let z_inv2 = mul_mod(&z_inv, &z_inv, &P);
    let z_inv3 = mul_mod(&z_inv2, &z_inv, &P);
    let x = mul_mod(&pt.x, &z_inv2, &P);
    let y = mul_mod(&pt.y, &z_inv3, &P);
    let mut out = [0u8; 65];
    out[0] = 0x04;
    out[1..33].copy_from_slice(&to_be_bytes(&x));
    out[33..65].copy_from_slice(&to_be_bytes(&y));
    Ok(out)
}

fn is_on_curve(x: &U256, y: &U256) -> bool {
    if ge(x, &P) || ge(y, &P) { return false; }
    let lhs = mul_mod(y, y, &P);
    let x2 = mul_mod(x, x, &P);
    let x3 = mul_mod(&x2, x, &P);
    let three_x = add_mod(&add_mod(x, x, &P), x, &P);
    let rhs = add_mod(&sub_mod(&x3, &three_x, &P), &B_COEFF, &P);
    lhs == rhs
}

fn decode_uncompressed_point(bytes: &[u8]) -> Result<JacPoint, String> {
    if bytes.len() != 65 || bytes[0] != 0x04 {
        return Err("invalid P-256 uncompressed point encoding".into());
    }
    let x = from_be_bytes_exact(&bytes[1..33]);
    let y = from_be_bytes_exact(&bytes[33..65]);
    if !is_on_curve(&x, &y) {
        return Err("P-256 point is not on curve".into());
    }
    Ok(affine_to_jac(x, y))
}

fn decompress_point(x_be: &[u8; 32], odd: bool) -> JacPoint {
    let x = from_be_bytes_exact(x_be);
    let x2 = mul_mod(&x, &x, &P);
    let x3 = mul_mod(&x2, &x, &P);
    let three_x = add_mod(&add_mod(&x, &x, &P), &x, &P);
    let rhs = add_mod(&sub_mod(&x3, &three_x, &P), &B_COEFF, &P);
    let y = pow_mod(&rhs, &P_PLUS_1_DIV_4, &P);
    let chosen_y = if ((y[0] & 1) == 1) == odd { y } else { sub_mod(&ZERO, &y, &P) };
    affine_to_jac(x, chosen_y)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let k = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&k, data);
    tag.as_ref().try_into().expect("32-byte HMAC-SHA256")
}

fn hkdf_sha256(salt: &[u8], ikm: &[u8], info: &[u8], out_len: usize) -> Vec<u8> {
    let zero_salt = [0u8; 32];
    let eff_salt = if salt.is_empty() { &zero_salt[..] } else { salt };
    let prk = hmac_sha256(eff_salt, ikm);
    let mut okm = Vec::with_capacity(out_len + 32);
    let mut prev: Vec<u8> = Vec::new();
    let mut counter: u8 = 1;
    while okm.len() < out_len {
        let mut msg = Vec::with_capacity(prev.len() + info.len() + 1);
        msg.extend_from_slice(&prev);
        msg.extend_from_slice(info);
        msg.push(counter);
        let block = hmac_sha256(&prk, &msg);
        okm.extend_from_slice(&block);
        prev = block.to_vec();
        counter = counter.wrapping_add(1);
    }
    okm.truncate(out_len);
    okm
}

pub(crate) struct Spake2Keys {
    pub(crate) kc_a: [u8; 16],
    pub(crate) kc_b: [u8; 16],
}

fn derive_keys(
    id_a: &[u8],
    id_b: &[u8],
    p_a: &[u8; 65],
    p_b: &[u8; 65],
    k_bytes: &[u8; 65],
    w_bytes: &[u8; 32],
    aad: &[u8],
) -> Spake2Keys {
    let mut tt = Vec::with_capacity(id_a.len() + id_b.len() + 280);
    for item in [id_a, id_b, &p_a[..], &p_b[..], &k_bytes[..], &w_bytes[..]] {
        tt.extend_from_slice(&(item.len() as u64).to_le_bytes());
        tt.extend_from_slice(item);
    }
    let hash_tt: [u8; 32] = Sha256::digest(&tt).into();
    let mut info = Vec::with_capacity(16 + aad.len());
    info.extend_from_slice(b"ConfirmationKeys");
    info.extend_from_slice(aad);
    let kc = hkdf_sha256(&[], &hash_tt[16..32], &info, 32);
    let mut kc_a = [0u8; 16];
    let mut kc_b = [0u8; 16];
    kc_a.copy_from_slice(&kc[..16]);
    kc_b.copy_from_slice(&kc[16..32]);
    Spake2Keys { kc_a, kc_b }
}

pub(crate) fn generate_six_digit_code() -> Result<String, String> {
    // Rejection sampling for uniform [0, 999_999] with zero modulo bias
    let limit = u32::MAX - (u32::MAX % 1_000_000);
    let mut buf = [0u8; 4];
    loop {
        getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
        let n = u32::from_be_bytes(buf);
        if n < limit {
            return Ok(format!("{:06}", n % 1_000_000));
        }
    }
}

fn random_scalar() -> Result<[u8; 32], String> {
    let mut buf = [0u8; 40];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
    let reduced = reduce_be_bytes_mod(&buf, &N_MINUS_1);
    let k = add_raw(&reduced, &ONE).0;
    Ok(to_be_bytes(&k))
}

pub(crate) fn derive_spake2_password_scalar(code: &str, request_id: &str, owner_user_id: &str) -> [u8; 32] {
    let salt = format!("alook-spake2-w-v1:{request_id}:{owner_user_id}");
    let okm = hkdf_sha256(salt.as_bytes(), code.as_bytes(), b"alook-spake2-p256-w", 40);
    let reduced = reduce_be_bytes_mod(&okm, &N_MINUS_1);
    let w = add_raw(&reduced, &ONE).0;
    to_be_bytes(&w)
}

pub(crate) fn build_pairing_context(
    owner_user_id: &str, root_key_id: &str, request_id: &str,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    (
        format!("alook-main:{owner_user_id}:{root_key_id}").into_bytes(),
        format!("alook-device:{owner_user_id}:{request_id}").into_bytes(),
        format!("alook-pair-v1:{request_id}").into_bytes(),
    )
}

pub(crate) fn spake2_start_a(
    w_bytes: &[u8; 32],
    x_override: Option<[u8; 32]>,
) -> Result<([u8; 32], [u8; 65]), String> {
    let x_bytes = match x_override {
        Some(v) => v,
        None => random_scalar()?,
    };
    let w = reduce_be_bytes_mod(w_bytes, &N);
    let x = reduce_be_bytes_mod(&x_bytes, &N);
    if is_zero(&w) || is_zero(&x) {
        return Err("SPAKE2 zero scalar".into());
    }
    let g = affine_to_jac(GX, GY);
    let m = decompress_point(&M_X_BE, false);
    let p_a = jac_add(jac_mul(&x, g), jac_mul(&w, m));
    Ok((x_bytes, jac_to_uncompressed(p_a)?))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn spake2_finish_a(
    x_bytes: &[u8; 32], w_bytes: &[u8; 32], p_a: &[u8; 65], p_b_bytes: &[u8],
    id_a: &[u8], id_b: &[u8], aad: &[u8],
) -> Result<Spake2Keys, String> {
    let p_b_pt = decode_uncompressed_point(p_b_bytes)?;
    let p_b: [u8; 65] = p_b_bytes.try_into().map_err(|_| "invalid pB length".to_string())?;
    let (w, x) = (reduce_be_bytes_mod(w_bytes, &N), reduce_be_bytes_mod(x_bytes, &N));
    if is_zero(&w) || is_zero(&x) { return Err("SPAKE2 zero scalar".into()); }
    let k_pt = jac_mul(&x, jac_add(p_b_pt, jac_neg(jac_mul(&w, decompress_point(&N_X_BE, true)))));
    let k_bytes = jac_to_uncompressed(k_pt)?;
    Ok(derive_keys(id_a, id_b, p_a, &p_b, &k_bytes, w_bytes, aad))
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn spake2_finish_b_for_test(
    w_bytes: &[u8; 32], p_a_bytes: &[u8; 65], id_a: &[u8], id_b: &[u8], aad: &[u8], y_bytes: [u8; 32],
) -> Result<([u8; 65], Spake2Keys), String> {
    let p_a_pt = decode_uncompressed_point(p_a_bytes)?;
    let (w, y) = (reduce_be_bytes_mod(w_bytes, &N), reduce_be_bytes_mod(&y_bytes, &N));
    let (g, m_pt, n_pt) = (affine_to_jac(GX, GY), decompress_point(&M_X_BE, false), decompress_point(&N_X_BE, true));
    let p_b = jac_to_uncompressed(jac_add(jac_mul(&y, g), jac_mul(&w, n_pt)))?;
    let k_bytes = jac_to_uncompressed(jac_mul(&y, jac_add(p_a_pt, jac_neg(jac_mul(&w, m_pt)))))?;
    Ok((p_b, derive_keys(id_a, id_b, p_a_bytes, &p_b, &k_bytes, w_bytes, aad)))
}

pub(crate) fn compute_confirm_tag_b64url(key: &[u8; 16], signing_input: &str) -> String {
    URL_SAFE_NO_PAD.encode(hmac_sha256(key, signing_input.as_bytes()))
}

pub(crate) fn verify_confirm_tag_ct(key: &[u8; 16], signing_input: &str, presented_b64url: &str) -> bool {
    let Ok(presented) = URL_SAFE_NO_PAD.decode(presented_b64url.as_bytes()) else { return false };
    if presented.len() != 32 { return false; }
    let expected = hmac_sha256(key, signing_input.as_bytes());
    bool::from(expected.ct_eq(&presented[..]))
}
