# Reference values for src/indices.rs: soundecology 1.3.3 and seewave on the test signals.
# Rscript indices-reference.R > indices-reference.json   (packages: soundecology, seewave, tuneR)
suppressMessages({ library(tuneR); library(seewave); library(soundecology) })
lcg <- function(n) {   # 32-bit linear congruential generator, same as in the Rust test
  out <- numeric(n); s <- 1
  for (i in seq_len(n)) {
    hi <- floor(s / 65536); lo <- s %% 65536
    s <- ((((hi * 1664525) %% 65536) * 65536) + lo * 1664525 + 1013904223) %% 4294967296
    out[i] <- s
  }
  out / 4294967296 - 0.5
}
quiet <- function(e) { sink(nullfile()); on.exit(sink()); force(e) }
rows <- c()
for (rate in c(24000, 48000)) {
  n <- rate * 20; noise <- lcg(n); t <- (seq_len(n) - 1) / rate
  signals <- list(
    noise = 0.5 * noise,
    tone = 0.01 * noise + ifelse(t %% 1 < 0.4, 0.5 * sin(2 * pi * 3000 * t), 0),
    sweep = { u <- t %% 5; 0.02 * noise + 0.3 * sin(2 * pi * (500 * u + 900 * u * u)) + ifelse(t %% 2 < 0.3, 0.2 * sin(2 * pi * 7000 * t), 0) })
  for (name in names(signals)) {
    v <- signals[[name]] * 32767
    w <- Wave(left = as.integer(sign(v) * floor(abs(v) + 0.5)), samp.rate = rate, bit = 16)
    aci <- quiet(acoustic_complexity(w)); adi <- quiet(acoustic_diversity(w)); aei <- quiet(acoustic_evenness(w))
    bi <- quiet(bioacoustic_index(w)); nd <- quiet(ndsi(w))
    hf <- sh(meanspec(w, wl = 512, plot = FALSE)); ht <- th(env(w, envt = "hil", plot = FALSE))
    rows <- c(rows, sprintf('  {"signal": "%s", "rate": %d, "aci": %.6f, "adi": %.6f, "aei": %.6f, "bi": %.6f, "ndsi": %.6f, "hf": %.6f, "ht": %.6f}',
      name, rate, aci$AciTotAll_left_bymin, adi$adi_left, aei$aei_left, bi$left_area, nd$ndsi_left, hf, ht))
  }
}
cat("[\n", paste(rows, collapse = ",\n"), "\n]\n", sep = "")
