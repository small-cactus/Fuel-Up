// Server-only upstream station feed request builder.
// Never imported by the mobile client bundle.

const UPSTREAM_FUEL_MAP = {
    regular: { fuelProduct: 'regular_gas', fuelId: 1 },
    midgrade: { fuelProduct: 'midgrade_gas', fuelId: 2 },
    premium: { fuelProduct: 'premium_gas', fuelId: 3 },
    diesel: { fuelProduct: 'diesel', fuelId: 4 },
    e85: { fuelProduct: 'e85', fuelId: 5 },
};

function normalizeFuelTypeName(fuelType) {
    return String(fuelType || 'regular').trim().toLowerCase();
}

export function buildUpstreamStationGraphQLRequest({ latitude, longitude, fuelType = 'regular' }) {
    const fuelEntry = UPSTREAM_FUEL_MAP[normalizeFuelTypeName(fuelType)] || UPSTREAM_FUEL_MAP.regular;

    const query = `query LocationBySearchTerm($brandId: Int, $cursor: String, $fuel: Int, $lat: Float, $lng: Float, $maxAge: Int, $search: String) {
  locationBySearchTerm(lat: $lat lng: $lng search: $search priority: "locality") {
    countryCode displayName latitude longitude regionCode
    stations(brandId: $brandId cursor: $cursor fuel: $fuel lat: $lat lng: $lng maxAge: $maxAge priority: "locality") {
      count
      results {
        address { line1 locality region postalCode __typename }
        brands { name __typename }
        distance id name latitude longitude
        prices {
          cash { postedTime price __typename }
          credit { postedTime price __typename }
          fuelProduct __typename
        }
        ratingsCount starRating __typename
      }
      __typename
    }
    __typename
  }
}`;

    return {
        url: 'https://www.gasbuddy.com/graphql',
        body: {
            operationName: 'LocationBySearchTerm',
            variables: {
                fuel: fuelEntry.fuelId,
                maxAge: 0,
                lat: Number(latitude),
                lng: Number(longitude),
            },
            query,
        },
        headers: {
            'Content-Type': 'application/json',
            'Origin': 'https://www.gasbuddy.com',
            'Referer': 'https://www.gasbuddy.com/home',
            'apollo-require-preflight': 'true',
            'gbcsrf': '1.Y2RjCddx4SvvGneh',
        },
        fuelProduct: fuelEntry.fuelProduct,
    };
}
