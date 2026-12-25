' Address of the published channel data, ending in "/", for example
' "https://your-name.github.io/your-repo/".
' While empty, the app shows only the list bundled inside it and never updates.
function FeedBaseUrl() as string
    return "https://amirakhwand.github.io/MohabbatTV-Roku/"
end function

' Public Cloudflare R2 base URL for mirrored MP4 streams, ending in "/".
' Used as a fallback for deep links when an item does not carry a full streamUrl.
function StreamBaseUrl() as string
    return "https://pub-0dbce6841bf140bba87691cf92147ed6.r2.dev/"
end function
