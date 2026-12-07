export function trendLaurelColor(rank, primaryTextColor) {
    switch (rank) {
        case 1: return primaryTextColor;
        case 2: return '#8f8f8f';
        case 3: return '#CD7F32';
        default: return null;
    }
}
