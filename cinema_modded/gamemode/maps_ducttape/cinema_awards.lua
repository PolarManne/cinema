hook.Add( "InitPostEntity", "cinema_awards", function()
if !Location then return end

Location.Add( "cinema_awards",
{
	["Theater"] =
	{
		Min = Vector( -896, -896, -63),
		Max = Vector( 896, 767, 1023),
		Theater = {
			Name = "Theater",
			Flags = THEATER_REPLICATED,
			Pos = Vector( -384, 751.5, 384 ),
			Ang = Angle(0,0,0),
			Width = 768,
			Height = 384,
			--[[ ThumbInfo = {
				Pos = Vector( 1330, -1426, -44 ),
				Ang = Angle(0, -124, 0),
			} ]]
		}
	},
	["Entrance"] =
	{
		Min = Vector( -896, -1023, 160),
		Max = Vector( 896, -896, 1023)
	}
} )
end )