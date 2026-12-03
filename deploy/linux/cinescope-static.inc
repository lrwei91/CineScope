index index.html;
charset utf-8;
gzip on;
gzip_vary on;
gzip_types text/css application/javascript application/json application/manifest+json image/svg+xml;
add_header X-Content-Type-Options nosniff always;
location ~ /\. { deny all; }
location = /manifest.webmanifest {
    types { application/manifest+json webmanifest; }
    add_header Cache-Control "public, max-age=0, must-revalidate";
    add_header X-Content-Type-Options nosniff always;
}
location ~* \.(html|json)$ {
    add_header Cache-Control "public, max-age=0, must-revalidate";
    add_header X-Content-Type-Options nosniff always;
    try_files $uri =404;
}
# Poster files change when 豆瓣 data refreshes, so keep seven days instead of immutable.
location /poster-thumbnails/ {
    add_header Cache-Control "public, max-age=604800";
    add_header X-Content-Type-Options nosniff always;
    try_files $uri =404;
}
location /posters/ {
    add_header Cache-Control "public, max-age=604800";
    add_header X-Content-Type-Options nosniff always;
    try_files $uri =404;
}
location / {
    add_header Cache-Control "public, max-age=0, must-revalidate";
    add_header X-Content-Type-Options nosniff always;
    try_files $uri $uri/ =404;
}
