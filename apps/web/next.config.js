/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [
      {
        // Lista explicita: un patron por extension pisaria /_next/static.
        source:
          "/:file(logo-munet\\.png|c3-logo-azul\\.png|c3-logo-blanco\\.png|mun-esen-claro\\.jpg|mun-esen-oscuro\\.jpg)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=604800, stale-while-revalidate=86400",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
