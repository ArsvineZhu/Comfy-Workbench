package training

import (
	"image"
	"math"
	"strings"
)

// CIE 1976 L*a*b* and IEC 61966-2-1 sRGB D65 colorimetric constants.
const (
	srgbByteMax      = 255.0
	srgbLinearCutoff = 0.04045
	srgbLinearDiv    = 12.92
	srgbGammaOffset  = 0.055
	srgbGammaDiv     = 1.055
	srgbGammaExp     = 2.4
	// sRGB to CIE XYZ (D65) matrix coefficients ( scaled to Yn = 100.0 )
	xyzRx = 41.24564
	xyzGx = 35.75761
	xyzBx = 18.04375
	xyzRy = 21.26729
	xyzGy = 71.51522
	xyzBy = 7.21750
	xyzRz = 1.93339
	xyzGz = 11.91920
	xyzBz = 95.03041
	// CIE D65 2-degree standard illuminant reference white
	d65RefX = 95.047
	d65RefY = 100.000
	d65RefZ = 108.883
	// CIE Lab piecewise transfer constants (216/24389 and 24389/(27*116))
	labEpsilon = 0.008856451679035631
	labSlope   = 7.787037037037037
	labOffset  = 16.0 / 116.0
	labCubeExp = 1.0 / 3.0
	labLScale  = 116.0
	labLSub    = 16.0
	labAScale  = 500.0
	labBScale  = 200.0
	// Perceptual regime classification cutoffs in CIE L*a*b*
	labSampleSide         = 64
	regimeNightLMax       = 36.0
	regimeSunsetBMin      = 14.0
	regimeSunsetAMin      = 4.0
	regimeStudioChromaMax = 5.0
	alphaVisibleMin       = 32768
)

// LabStats holds mean CIE 1976 L*a*b* coordinates for an image or dataset.
type LabStats struct {
	L float64
	A float64
	B float64
}

// sRGBToLab converts an 8-bit sRGB pixel (r, g, b) into CIE 1976 (L*, a*, b*) under D65.
func sRGBToLab(r, g, b uint8) (l, a, bCh float64) {
	lr := srgbChannelToLinear(float64(r) / srgbByteMax)
	lg := srgbChannelToLinear(float64(g) / srgbByteMax)
	lb := srgbChannelToLinear(float64(b) / srgbByteMax)
	x := (lr*xyzRx + lg*xyzGx + lb*xyzBx) / d65RefX
	y := (lr*xyzRy + lg*xyzGy + lb*xyzBy) / d65RefY
	z := (lr*xyzRz + lg*xyzGz + lb*xyzBz) / d65RefZ
	fx := labF(x)
	fy := labF(y)
	fz := labF(z)
	l = labLScale*fy - labLSub
	a = labAScale * (fx - fy)
	bCh = labBScale * (fy - fz)
	return l, a, bCh
}

func srgbChannelToLinear(c float64) float64 {
	if c <= srgbLinearCutoff {
		return c / srgbLinearDiv
	}
	return math.Pow((c+srgbGammaOffset)/srgbGammaDiv, srgbGammaExp)
}

func labF(t float64) float64 {
	if t > labEpsilon {
		return math.Pow(t, labCubeExp)
	}
	return labSlope*t + labOffset
}

// ComputeImageLab samples visible pixels of img on a bounded grid and returns mean CIE Lab statistics.
func ComputeImageLab(img image.Image) LabStats {
	bounds := img.Bounds()
	w := bounds.Dx()
	h := bounds.Dy()
	if w <= 0 || h <= 0 {
		return LabStats{}
	}
	stepX := max(1, w/labSampleSide)
	stepY := max(1, h/labSampleSide)
	var sumL, sumA, sumB float64
	var count int
	for y := bounds.Min.Y; y < bounds.Max.Y; y += stepY {
		for x := bounds.Min.X; x < bounds.Max.X; x += stepX {
			r16, g16, b16, a16 := img.At(x, y).RGBA()
			if a16 < alphaVisibleMin {
				continue
			}
			l, a, b := sRGBToLab(uint8(r16>>8), uint8(g16>>8), uint8(b16>>8))
			sumL += l
			sumA += a
			sumB += b
			count++
		}
	}
	if count == 0 {
		return LabStats{}
	}
	inv := 1.0 / float64(count)
	return LabStats{L: sumL * inv, A: sumA * inv, B: sumB * inv}
}

// ClassifyLightingRegime classifies an image into "night", "sunset", "studio", or "daylight"
// combining vocabulary tag sets (night_tags.txt, sunset_tags.txt, lighting_tags.txt) and CIE Lab statistics.
func ClassifyLightingRegime(stats LabStats, tags []string, nightTags, sunsetTags, lightingTags map[string]bool) string {
	hasNightTag := false
	hasSunsetTag := false
	hasDaylightTag := false
	for _, rawTag := range tags {
		canon := normalizeTagToken(rawTag)
		if canon == "" {
			continue
		}
		if nightTags[canon] {
			hasNightTag = true
		}
		if sunsetTags[canon] {
			hasSunsetTag = true
		}
		if lightingTags[canon] && !nightTags[canon] && !sunsetTags[canon] {
			switch canon {
			case "indoors", "spotlight":
			default:
				hasDaylightTag = true
			}
		}
	}
	if hasNightTag || stats.L < regimeNightLMax {
		return "night"
	}
	if hasSunsetTag || (stats.B >= regimeSunsetBMin && stats.A >= regimeSunsetAMin) {
		return "sunset"
	}
	chroma := math.Hypot(stats.A, stats.B)
	if !hasDaylightTag && chroma <= regimeStudioChromaMax {
		return "studio"
	}
	return "daylight"
}

func normalizeTagToken(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "_", " ")
	return strings.Join(strings.Fields(s), " ")
}
