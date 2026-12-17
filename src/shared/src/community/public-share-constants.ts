export const OPEN_ARTIFACT_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"

export const OPEN_ARTIFACT_FRAME_ALLOW =
  "clipboard-read; clipboard-write; fullscreen"

export const PUBLIC_PAGE_TESTIDS = {
  publicPageFrame: "public-page-frame",
  publicPageLoading: "public-page-loading",
  publicPageBadge: "public-page-badge",
  publicPageBadgeLink: "public-page-badge-link",
  publicPageBadgeDismiss: "public-page-badge-dismiss",
  publicPageUnavailable: "public-page-unavailable",
  publicDocArticle: "public-doc-article",
  publicSlidesDeck: "public-slides-deck",
} as const

export const ALOOK_PUBLIC_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" fill="none"><g clip-path="url(#a)"><path d="M-26.6 311.2-39.9 185C-56 31.6 22.4-72.3 148.9-102.7 194.5-113.8 206.8-178.9 309.8-189.7 482.2-207.8 613.3-72.8 633 114.3l13.3 126.2c12.1 115.6-86.4 189.8-317.7 214.1S-14.4 426.9-26.6 311.2Z" fill="#FE4365"/><path d="m523.7 365.2 26.9-306.6c5.7-65.2 60.6-97 127.7-91.2L1015.5-3.1c67.1 5.9 115.6 46.8 109.9 112l-26.8 306.5c-8.7 99.7-100 149.6-301.2 132s-282.4-82.6-273.7-182.2Z" fill="#8A5A9E"/><path d="m-78.8 606.4-7.1-101.8c-7.1-101.7 47-156.6 120.4-178.8-7.5-59.1 37.9-91.3 86.3-57.2 15-53.8 91.3-59.2 112.1-6.1 49.8-42.7 106.4-12.6 103.7 45.6 69.2 15.6 113.1 58.5 120.1 158.6l7.2 101.7c6.5 93.3-74.8 150.1-261.3 163.2S-72.3 699.7-78.8 606.4Z" fill="#45ADA8"/><path d="m-110 949.4 10.2-97.4C-85.8 719 24.7 635.4 172.1 637.8c158.9 1.9 264.1 109.8 247.4 268.8l-10.3 97.3c-9.4 89.3-95.6 129.4-274.1 110.7s-254.5-76-245.1-165.2Z" fill="#6A8CAF"/><path d="m73.4 800 6.9-198c8.4-240.8 152.1-384.4 354.3-403.8 72.9-7.4 106.1-105.3 267.8-99.7 270.5 9.5 443.9 246.8 433.6 540.4l-6.9 198c-6.3 181.4-174.7 274.6-537.6 262S67 981.4 73.4 800Z" fill="#FF9915"/><circle cx="499.8" cy="467.5" r="69.5" fill="#fff"/><circle cx="522.4" cy="480.5" r="33" fill="#000"/><circle cx="758.5" cy="467.5" r="69.5" fill="#fff"/><circle cx="781.1" cy="480.5" r="33" fill="#000"/><path d="M711.5 571.1c10.6-8.1 25.9-6 34 4.6 8.1 10.7 6 25.9-4.7 34-60.2 45.8-132.2 59.5-213.4 43.3-13.2-2.6-21.7-15.4-19.1-28.5 2.7-13.2 15.4-21.7 28.6-19.1 69.7 14 127 1.8 174.6-34.3Z" fill="#000"/></g><defs><clipPath id="a"><rect width="1024" height="1024" rx="236" fill="#fff"/></clipPath></defs></svg>`

export const ALOOK_PUBLIC_FAVICON_ICO_BASE64 =
  "AAABAAIAICAAAAAAIAAtAwAAJgAAABAQAAAAACAArQEAAFMDAACJUE5HDQoaCgAAAA1JSERSAAAAIAAAACAIBgAAAHN6evQAAAL0SURBVHgB7cADoCRZlsbx/3fujcjMp3JLY65t27Zt27Zt27ZtaYyelkqvnjIzIu75drdqeqaHO2vVr/Lfi8q/g7/rwceZlq9F+qW5n+K3oV3SB579a/5liH8Df9eDjzMcfhbw0bxgf43iu+kW36P3uXWX5w/xr+Rvu+61yfwu8IN5kehWIt5HH3DPb/O8EP8Cf9d1D2ZorwW8NPDawEvzbxIfow+696t5TogXwN923WuT7auAl+Y/ingffeDZ7+bZEM/F3/Xg4wxH3wV+a/5T6G30Qff9NFcgHsDf9eDjDIe/Bbw0/2l0K/3Gy+h9bt0FCB5oPPwp4KX5T+UHMx5+NlcQPJO/9cx7Y16b/wrmvbiC4H7WZ/EvOfXi8OY/BW/43XDqxXker/J58OY/BS/3CfwLjvtbz7w3QAD4W8+8N/jB/Eve/Kfghlfja37myey+9OfzHF7ig+AlPojfftLIT9/+CLj+1Xjh9NYAAYD12rwoZsf47d/+bT76oz+ar/6OH+c59DsAfPZnfzZv8zZvA9s380LZrwUgAH/LmYvAcf4lj3xneO2v5au/4ot574f8LcfP/TrP0h+Dt/hpfvvvzrL7tD/mraev5F/Ul4cIwN9yxvx3iPI64W8989L8O916Pnmf79lHH3SWW88n/wpUVI7jxr/Ge3/3Ps+4kADcer5x67nGsUXwWW++yYNPBf8KVP4N3vqlZ/z2k0b++vaJ93rlOQ8+XXjrl+o5viH+laj8G7z1S/e89Uv3/Aeg8t+Lyn8vKpmvzX8fgojf5r8Plf9G+oB7fjv0Aff8NugZ/JfTMwACAPTV/Nf7boAA0Afd+9Wg7+G/jP6GfuOrAYJn0gfd994QH8N/Ov0Nfby13ufWXQDxXPxd1z2YId8b/NHAMf7jXAJ9Nf3GV+t9bt3lCsQL4W+77rVxe2vMS4MeDH4Q/yp6BvDbyL9Nt/nTep9bd3lOiH8lf9t1r8393B6M9WAA5FtRuZVn0gfc89v8yxD/vfhHkmLRkLMzLAUAAAAASUVORK5CYIKJUE5HDQoaCgAAAA1JSERSAAAAEAAAABAIBgAAAB/z/2EAAAF0SURBVHgB7cADoCRZlsbx/3fujcjMp3JLY65t27Zt27Zt27ZtaYyelkqvnjIzIu75drdqeqaHO2vVr/Iv8LeeeWkox+h4ht7nnlt5TogXwN9yzVsDXwV+MM/216DP0Qfd99NcgXgAf9t1r022twJeG3hpXqD4GH3QvV8NIJ7J33Lmq4CP5kWmt9EH3ffTAeBvueazgY/mX+erAMLfdd2DwR/FAz34Tbn1VX8Krn81AHi5T+DWV/0p6I/xbH6wv+261w6GfGngOM/lu3/817h1twBAf4zP+pJvgNkxnkPma8vfcs1ngz+L57J7ZGoRB2vz648feIeXmzGrPBd9T0U+jnkef3X7xC/83cBGL17xwR2zyvPhB1fMS/N8vM6jOl7nUR0vlLRb+fcwfx1Iu/zbEZjv5t9KvjX0Qff9NOJr+NeSfkYfePa7xTP5u657MGP7aKzXBr8UL9jvIL5bH3j2uwHEC+Fvu+61uV/lVr3PPbfynPhHqR9kX2kLnZkAAAAASUVORK5CYII="
