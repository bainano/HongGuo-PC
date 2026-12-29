import React from 'react';

// 收藏 / 分享图标（图形扒自原站：星形 + 纸飞机，46×46 视图框）
// 播放页画面浮层与详情页 hero 右上角共用同一份 path，避免两处各画一套漂移。
// 填充用 currentColor：播放页继承按钮的白色（hsla 0,0%,100%,.95），详情页可随激活态改色。
const FAVORITE_D =
  'M23 8.6c.9 0 1.7.5 2.1 1.3l3.9 7.9 8.7 1.3c.9.1 1.6.8 1.9 1.6.3.9 0 1.8-.6 2.4l-6.3 6.1 1.5 8.7c.2.9-.2 1.8-.9 2.3-.7.5-1.7.6-2.5.2L23 36.3l-7.8 4.1c-.8.4-1.8.3-2.5-.2-.7-.5-1.1-1.4-.9-2.3l1.5-8.7-6.3-6.1c-.6-.6-.9-1.5-.6-2.4.3-.8 1-1.5 1.9-1.6l8.7-1.3 3.9-7.9c.4-.8 1.2-1.3 2.1-1.3Z';
const SHARE_D =
  'M20.6445 11.8318C20.6449 10.1158 22.6247 9.15631 23.9717 10.2195L37.6074 20.9851C38.9092 22.0132 38.9092 23.9873 37.6074 25.0154L23.9717 35.78C22.6245 36.8436 20.6445 35.8841 20.6445 34.1677V28.9773C15.9185 29.1381 12.7911 32.2499 10.2695 34.7468C9.20034 35.8056 7.08398 35.0552 7.08398 33.5505V33.2048C7.08415 25.2122 12.8279 18.41 20.6445 17.0251V11.8318Z';

export function FavoriteSvg({ size = 46, className = '', ...rest }) {
  return (
    <svg
      className={className}
      viewBox="0 0 46 46"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      {...rest}
    >
      <path d={FAVORITE_D} fill="currentColor" />
    </svg>
  );
}

export function ShareSvg({ size = 46, className = '', ...rest }) {
  return (
    <svg
      className={className}
      viewBox="0 0 46 46"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      {...rest}
    >
      <path d={SHARE_D} fill="currentColor" />
    </svg>
  );
}
